import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { addComment } from "../services/comments";
import { createIssue, updateIssue } from "../services/issues";
import {
	buildPushPayload,
	MAX_PUSH_RECIPIENTS_PER_EVENT,
	notifyIssueAssignment,
	notifyIssueReply,
} from "../services/push";
import {
	seedComment,
	seedGroupGrant,
	seedIssue,
	seedMember,
	seedProject,
	seedWorkspace,
} from "./helpers";
import {
	decryptPushBody,
	hubWithPresence,
	pushCtx,
	seedProjectMember,
	seedPushFixture,
	seedPushPreference,
	seedPushSubscription,
	stubPushFetch,
	subscriptionRow,
} from "./push-helpers";
import { resetRateLimits } from "./rate-limit-reset";

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

type FetchCall = [string, RequestInit];

function fetchCalls(fetchMock: ReturnType<typeof vi.fn>): FetchCall[] {
	return fetchMock.mock.calls as unknown as FetchCall[];
}

function endpointsCalled(fetchMock: ReturnType<typeof vi.fn>): string[] {
	return fetchCalls(fetchMock).map(([url]) => url);
}

async function decryptedPayloads(fetchMock: ReturnType<typeof vi.fn>): Promise<unknown[]> {
	return Promise.all(
		fetchCalls(fetchMock).map(([, init]) => decryptPushBody(init.body as Uint8Array))
	);
}

describe("Web Push payload contract", () => {
	it("is only {kind, path} with a same-origin issue view path", () => {
		const issueId = crypto.randomUUID();
		expect(JSON.parse(buildPushPayload("assignment", issueId)!)).toEqual({
			kind: "assignment",
			path: `/issues/view?id=${issueId}`,
		});
		expect(JSON.parse(buildPushPayload("reply", issueId)!)).toEqual({
			kind: "reply",
			path: `/issues/view?id=${issueId}`,
		});
		expect(buildPushPayload("assignment", "not-a-uuid")).toBeNull();
		expect(buildPushPayload("assignment", "../admin")).toBeNull();
	});
});

describe("Assignment trigger", () => {
	it("notifies a newly assigned member with an assignment payload and no per-success write", async () => {
		const f = await seedPushFixture();
		const issue = await seedIssue(f.workspace.id, f.project.id, f.owner.id, {
			title: "Assign me",
		});
		const device = await seedPushSubscription(f.workspace.id, f.member.id);
		const before = await subscriptionRow(device.id);
		const fetchMock = stubPushFetch(201);

		await updateIssue(pushCtx(f, f.owner.id, { role: "owner" }), issue.id, {
			assigneeIds: [f.member.id],
		});

		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(endpointsCalled(fetchMock)).toEqual([device.endpoint]);
		expect(await decryptedPayloads(fetchMock)).toEqual([
			{ kind: "assignment", path: `/issues/view?id=${issue.id}` },
		]);
		expect(await subscriptionRow(device.id)).toEqual(before);
		expect(
			await env.DB.prepare("SELECT failure_count FROM push_subscriptions WHERE id = ?")
				.bind(device.id)
				.first<{ failure_count: number }>()
		).toEqual({ failure_count: 0 });
	});

	it("writes no D1 rows for a successful delivery (only reads)", async () => {
		const f = await seedPushFixture();
		const issue = await seedIssue(f.workspace.id, f.project.id, f.owner.id, {
			title: "No success write",
		});
		await seedPushSubscription(f.workspace.id, f.member.id);
		const fetchMock = stubPushFetch(201);
		const prepareSpy = vi.spyOn(env.DB, "prepare");
		const batchSpy = vi.spyOn(env.DB, "batch");

		await notifyIssueAssignment(pushCtx(f, f.owner.id, { role: "owner" }), {
			projectId: f.project.id,
			issueId: issue.id,
			assigneeIds: [f.member.id],
		});

		expect(fetchMock).toHaveBeenCalledTimes(1);
		const writes = prepareSpy.mock.calls
			.map(([sql]) => String(sql))
			.filter((sql) => /^\s*(insert|update|delete)\b/i.test(sql));
		expect(writes).toEqual([]);
		expect(batchSpy).not.toHaveBeenCalled();
	});

	it("notifies assignees added while creating an issue", async () => {
		const f = await seedPushFixture();
		const device = await seedPushSubscription(f.workspace.id, f.member.id);
		const fetchMock = stubPushFetch(201);

		const created = await createIssue(pushCtx(f, f.owner.id, { role: "owner" }), {
			projectId: f.project.id,
			title: "Assigned on create",
			assigneeIds: [f.member.id],
		});

		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(endpointsCalled(fetchMock)).toEqual([device.endpoint]);
		expect(await decryptedPayloads(fetchMock)).toEqual([
			{ kind: "assignment", path: `/issues/view?id=${created.id}` },
		]);
	});

	it("does not notify the actor, someone who already had the issue, or without push config", async () => {
		const f = await seedPushFixture();
		const issue = await seedIssue(f.workspace.id, f.project.id, f.owner.id, {
			title: "Self and repeat",
		});
		await seedPushSubscription(f.workspace.id, f.owner.id);
		const fetchMock = stubPushFetch(201);
		const ctx = pushCtx(f, f.owner.id, { role: "owner" });

		// Assigning yourself is an actor exclusion.
		await updateIssue(ctx, issue.id, { assigneeIds: [f.owner.id] });
		expect(fetchMock).not.toHaveBeenCalled();

		// Re-assigning the same person is not a new assignment.
		await updateIssue(ctx, issue.id, { assigneeIds: [f.member.id] });
		expect(fetchMock).toHaveBeenCalledTimes(0); // member has no device
		await seedPushSubscription(f.workspace.id, f.member.id);
		fetchMock.mockClear();
		await updateIssue(ctx, issue.id, { assigneeIds: [f.member.id] });
		expect(fetchMock).not.toHaveBeenCalled();

		// With WEB_PUSH_* unset (feature off) nothing is delivered.
		const second = await seedIssue(f.workspace.id, f.project.id, f.owner.id, {
			title: "Feature off",
		});
		await updateIssue(pushCtx(f, f.owner.id, { role: "owner", webPush: false }), second.id, {
			assigneeIds: [f.member.id],
		});
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("only notifies the newly added assignee when the set grows", async () => {
		const f = await seedPushFixture();
		const second = await seedProjectMember(f.workspace.id, f.project.id);
		const issue = await seedIssue(f.workspace.id, f.project.id, f.owner.id, {
			title: "Grow set",
			assigneeId: f.member.id,
		});
		const memberDevice = await seedPushSubscription(f.workspace.id, f.member.id);
		const secondDevice = await seedPushSubscription(f.workspace.id, second.id);
		const fetchMock = stubPushFetch(201);

		await updateIssue(pushCtx(f, f.owner.id, { role: "owner" }), issue.id, {
			assigneeIds: [f.member.id, second.id],
		});

		expect(endpointsCalled(fetchMock)).toEqual([secondDevice.endpoint]);
		expect(endpointsCalled(fetchMock)).not.toContain(memberDevice.endpoint);
	});

	it("rechecks project preference and current access at send time", async () => {
		const f = await seedPushFixture();
		const issue = await seedIssue(f.workspace.id, f.project.id, f.owner.id, {
			title: "Gating",
		});
		await seedPushSubscription(f.workspace.id, f.member.id);
		const fetchMock = stubPushFetch(201);

		await seedPushPreference(f.workspace.id, f.member.id, f.project.id, false);
		await notifyIssueAssignment(pushCtx(f, f.owner.id, { role: "owner" }), {
			projectId: f.project.id,
			issueId: issue.id,
			assigneeIds: [f.member.id],
		});
		expect(fetchMock).not.toHaveBeenCalled();

		await seedPushPreference(f.workspace.id, f.member.id, f.project.id, true);
		// Revoke the project grant; the member is still a workspace member.
		await env.DB.prepare(
			"DELETE FROM group_project_grants WHERE project_id = ? AND group_id IN (SELECT group_id FROM user_group_members WHERE user_id = ?)"
		)
			.bind(f.project.id, f.member.id)
			.run();
		await notifyIssueAssignment(pushCtx(f, f.owner.id, { role: "owner" }), {
			projectId: f.project.id,
			issueId: issue.id,
			assigneeIds: [f.member.id],
		});
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("fans out to every device of a recipient", async () => {
		const f = await seedPushFixture();
		const issue = await seedIssue(f.workspace.id, f.project.id, f.owner.id, {
			title: "Two devices",
		});
		const first = await seedPushSubscription(f.workspace.id, f.member.id);
		const second = await seedPushSubscription(f.workspace.id, f.member.id);
		const fetchMock = stubPushFetch(201);

		await notifyIssueAssignment(pushCtx(f, f.owner.id, { role: "owner" }), {
			projectId: f.project.id,
			issueId: issue.id,
			assigneeIds: [f.member.id],
		});

		expect(endpointsCalled(fetchMock).sort()).toEqual([first.endpoint, second.endpoint].sort());
	});

	it("delivers to a device on the event's workspace and never to an outsider of that workspace", async () => {
		const f = await seedPushFixture();
		const otherWorkspace = await seedWorkspace(`other-${crypto.randomUUID().slice(0, 8)}`);
		const otherProject = await seedProject(otherWorkspace.id, "OTHER");
		const otherMember = await seedProjectMember(otherWorkspace.id, otherProject.id);
		const otherDevice = await seedPushSubscription(otherWorkspace.id, otherMember.id);
		const outsider = await seedProjectMember(otherWorkspace.id, otherProject.id);
		await seedPushSubscription(otherWorkspace.id, outsider.id);
		const issue = await seedIssue(otherWorkspace.id, otherProject.id, otherMember.id, {
			title: "Cross workspace",
		});
		const otherCtx = pushCtx({ workspace: { id: otherWorkspace.id } }, f.owner.id, {
			role: "owner",
		});
		const fetchMock = stubPushFetch(201);

		await notifyIssueAssignment(otherCtx, {
			projectId: otherProject.id,
			issueId: issue.id,
			assigneeIds: [otherMember.id],
		});
		expect(endpointsCalled(fetchMock)).toEqual([otherDevice.endpoint]);

		// The outsider is a member of the other workspace, not this one.
		fetchMock.mockClear();
		await notifyIssueAssignment(pushCtx(f, f.owner.id, { role: "owner" }), {
			projectId: f.project.id,
			issueId: issue.id,
			assigneeIds: [outsider.id],
		});
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("scopes delivery to the workspace/site a device was registered on", async () => {
		const f = await seedPushFixture();
		const siteB = await seedWorkspace(`site-b-${crypto.randomUUID().slice(0, 8)}`);
		const projectB = await seedProject(siteB.id, "SITEB");
		await seedMember(siteB.id, f.member.id, "member");
		await seedGroupGrant(siteB.id, f.member.id, projectB.id, "member");
		const deviceA = await seedPushSubscription(f.workspace.id, f.member.id);
		const issueA = await seedIssue(f.workspace.id, f.project.id, f.member.id, {
			title: "Site A issue",
		});
		const issueB = await seedIssue(siteB.id, projectB.id, f.member.id, {
			title: "Site B issue",
		});
		const ctxA = pushCtx(f, f.owner.id, { role: "owner" });
		const ctxB = pushCtx({ workspace: { id: siteB.id } }, f.owner.id, { role: "owner" });
		const fetchMock = stubPushFetch(201);

		await notifyIssueAssignment(ctxA, {
			projectId: f.project.id,
			issueId: issueA.id,
			assigneeIds: [f.member.id],
		});
		expect(endpointsCalled(fetchMock)).toEqual([deviceA.endpoint]);

		// Same user is a member of site B, but their only device is registered on site A.
		fetchMock.mockClear();
		await notifyIssueAssignment(ctxB, {
			projectId: projectB.id,
			issueId: issueB.id,
			assigneeIds: [f.member.id],
		});
		expect(fetchMock).not.toHaveBeenCalled();

		// A second registration on site B gets its own endpoint; each site receives only
		// its own events.
		const deviceB = await seedPushSubscription(siteB.id, f.member.id);
		await notifyIssueAssignment(ctxB, {
			projectId: projectB.id,
			issueId: crypto.randomUUID(),
			assigneeIds: [f.member.id],
		});
		expect(endpointsCalled(fetchMock)).toEqual([deviceB.endpoint]);
		fetchMock.mockClear();
		await notifyIssueAssignment(ctxA, {
			projectId: f.project.id,
			issueId: crypto.randomUUID(),
			assigneeIds: [f.member.id],
		});
		expect(endpointsCalled(fetchMock)).toEqual([deviceA.endpoint]);
	});

	it("caps recipients per event", async () => {
		const f = await seedPushFixture();
		const issue = await seedIssue(f.workspace.id, f.project.id, f.owner.id, {
			title: "Many recipients",
		});
		const recipients: string[] = [];
		for (let i = 0; i < MAX_PUSH_RECIPIENTS_PER_EVENT + 2; i++) {
			const recipient = await seedProjectMember(f.workspace.id, f.project.id);
			recipients.push(recipient.id);
			await seedPushSubscription(f.workspace.id, recipient.id);
		}
		const fetchMock = stubPushFetch(201);

		await notifyIssueAssignment(pushCtx(f, f.owner.id, { role: "owner" }), {
			projectId: f.project.id,
			issueId: issue.id,
			assigneeIds: recipients,
		});

		expect(fetchMock).toHaveBeenCalledTimes(MAX_PUSH_RECIPIENTS_PER_EVENT);
	});
});

describe("Reply trigger", () => {
	it("notifies the creator, assignees and previous commenters except the actor", async () => {
		const f = await seedPushFixture();
		const assignee = await seedProjectMember(f.workspace.id, f.project.id);
		const commenter = await seedProjectMember(f.workspace.id, f.project.id);
		const bystander = await seedProjectMember(f.workspace.id, f.project.id);
		const issue = await seedIssue(f.workspace.id, f.project.id, f.member.id, {
			title: "Participants",
			assigneeId: assignee.id,
		});
		await seedComment(issue.id, commenter.id, "earlier comment");
		const devices = await Promise.all(
			[f.member.id, assignee.id, commenter.id, bystander.id].map((userId) =>
				seedPushSubscription(f.workspace.id, userId)
			)
		);
		const fetchMock = stubPushFetch(201);

		await addComment(pushCtx(f, f.owner.id, { role: "owner" }), {
			issueId: issue.id,
			body: "new comment",
		});

		const expectedEndpoints = devices.slice(0, 3).map((d) => d.endpoint);
		expect(endpointsCalled(fetchMock).sort()).toEqual(expectedEndpoints.sort());
		expect(endpointsCalled(fetchMock)).not.toContain(devices[3]!.endpoint);
		expect(await decryptedPayloads(fetchMock)).toEqual(
			Array(3).fill({ kind: "reply", path: `/issues/view?id=${issue.id}` })
		);
	});

	it("does not notify the author of the comment", async () => {
		const f = await seedPushFixture();
		const issue = await seedIssue(f.workspace.id, f.project.id, f.member.id, {
			title: "Own comment",
		});
		await seedPushSubscription(f.workspace.id, f.member.id);
		const fetchMock = stubPushFetch(201);

		await addComment(pushCtx(f, f.member.id, { role: "member" }), {
			issueId: issue.id,
			body: "self reply",
		});

		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("works when an agent token causes the comment", async () => {
		const f = await seedPushFixture();
		const issue = await seedIssue(f.workspace.id, f.project.id, f.member.id, {
			title: "Agent comment",
		});
		const device = await seedPushSubscription(f.workspace.id, f.member.id);
		const fetchMock = stubPushFetch(201);

		await addComment(pushCtx(f, f.owner.id, { role: "owner", authKind: "agent" }), {
			issueId: issue.id,
			body: "agent wrote this",
		});

		expect(endpointsCalled(fetchMock)).toEqual([device.endpoint]);
		expect(await decryptedPayloads(fetchMock)).toEqual([
			{ kind: "reply", path: `/issues/view?id=${issue.id}` },
		]);
	});

	it("honors mute and revoked access", async () => {
		const f = await seedPushFixture();
		const issue = await seedIssue(f.workspace.id, f.project.id, f.member.id, {
			title: "Muted reply",
		});
		await seedPushSubscription(f.workspace.id, f.member.id);
		const fetchMock = stubPushFetch(201);

		await seedPushPreference(f.workspace.id, f.member.id, f.project.id, false);
		await notifyIssueReply(pushCtx(f, f.owner.id, { role: "owner" }), {
			projectId: f.project.id,
			issueId: issue.id,
		});
		expect(fetchMock).not.toHaveBeenCalled();

		await seedPushPreference(f.workspace.id, f.member.id, f.project.id, true);
		await env.DB.prepare(
			"DELETE FROM group_project_grants WHERE project_id = ? AND group_id IN (SELECT group_id FROM user_group_members WHERE user_id = ?)"
		)
			.bind(f.project.id, f.member.id)
			.run();
		await notifyIssueReply(pushCtx(f, f.owner.id, { role: "owner" }), {
			projectId: f.project.id,
			issueId: issue.id,
		});
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("also fires for a comment folded into updateIssue", async () => {
		const f = await seedPushFixture();
		const issue = await seedIssue(f.workspace.id, f.project.id, f.member.id, {
			title: "Update comment",
		});
		const device = await seedPushSubscription(f.workspace.id, f.member.id);
		const fetchMock = stubPushFetch(201);

		await updateIssue(pushCtx(f, f.owner.id, { role: "owner" }), issue.id, {
			title: "Updated title",
			comment: "follow-up comment",
		});

		expect(endpointsCalled(fetchMock)).toEqual([device.endpoint]);
		expect(await decryptedPayloads(fetchMock)).toEqual([
			{ kind: "reply", path: `/issues/view?id=${issue.id}` },
		]);
	});
});

describe("Presence suppression", () => {
	it("skips a recipient with a focused socket reading the issue, asking the hub internally", async () => {
		const f = await seedPushFixture();
		const issue = await seedIssue(f.workspace.id, f.project.id, f.owner.id, {
			title: "Reading",
		});
		await seedPushSubscription(f.workspace.id, f.member.id);
		const hub = hubWithPresence(true);
		const fetchMock = stubPushFetch(201);

		await notifyIssueAssignment(pushCtx(f, f.owner.id, { role: "owner", hub: hub.namespace }), {
			projectId: f.project.id,
			issueId: issue.id,
			assigneeIds: [f.member.id],
		});

		expect(fetchMock).not.toHaveBeenCalled();
		const presenceCalls = hub.fetchMock.mock.calls.filter(([url]) =>
			String(url).endsWith("/presence")
		);
		expect(presenceCalls).toHaveLength(1);
		const body = JSON.parse(String((presenceCalls[0]![1] as RequestInit).body));
		expect(body).toEqual({ userId: f.member.id, issueId: issue.id });
	});

	it("fails open: a hub error still delivers the push", async () => {
		const f = await seedPushFixture();
		const issue = await seedIssue(f.workspace.id, f.project.id, f.owner.id, {
			title: "Hub down",
		});
		const device = await seedPushSubscription(f.workspace.id, f.member.id);
		const hub = hubWithPresence("error");
		const fetchMock = stubPushFetch(201);

		await notifyIssueAssignment(pushCtx(f, f.owner.id, { role: "owner", hub: hub.namespace }), {
			projectId: f.project.id,
			issueId: issue.id,
			assigneeIds: [f.member.id],
		});

		expect(endpointsCalled(fetchMock)).toEqual([device.endpoint]);
	});
});

describe("Delivery outcomes", () => {
	it("retires a subscription on 404 or 410", async () => {
		for (const status of [404, 410]) {
			const f = await seedPushFixture();
			const issue = await seedIssue(f.workspace.id, f.project.id, f.owner.id, {
				title: `Retire ${status}`,
			});
			const device = await seedPushSubscription(f.workspace.id, f.member.id);
			stubPushFetch(status);
			await notifyIssueAssignment(pushCtx(f, f.owner.id, { role: "owner" }), {
				projectId: f.project.id,
				issueId: issue.id,
				assigneeIds: [f.member.id],
			});
			expect(await subscriptionRow(device.id)).toBeNull();
		}
	});

	it("records transient failures, retires expired rows and caps retries", async () => {
		const f = await seedPushFixture();
		const issue = await seedIssue(f.workspace.id, f.project.id, f.owner.id, {
			title: "Failures",
		});
		const failing = await seedPushSubscription(f.workspace.id, f.member.id);
		stubPushFetch(500);
		await notifyIssueAssignment(pushCtx(f, f.owner.id, { role: "owner" }), {
			projectId: f.project.id,
			issueId: issue.id,
			assigneeIds: [f.member.id],
		});
		const failedRow = await subscriptionRow(failing.id);
		expect(failedRow?.failure_count).toBe(1);
		expect(failedRow?.last_status_code).toBe(500);
		expect(failedRow?.last_failure_at).not.toBeNull();
		expect(failedRow?.last_success_at).toBeNull();

		// A recovering send clears the failure state and records the success.
		const recovering = await seedPushSubscription(f.workspace.id, f.member.id, {
			failureCount: 1,
		});
		stubPushFetch(201);
		await resetRateLimits();
		await notifyIssueAssignment(pushCtx(f, f.owner.id, { role: "owner" }), {
			projectId: f.project.id,
			issueId: issue.id,
			assigneeIds: [f.member.id],
		});
		const recoveredRow = await subscriptionRow(recovering.id);
		expect(recoveredRow?.failure_count).toBe(0);
		expect(recoveredRow?.last_status_code).toBeNull();
		expect(recoveredRow?.last_success_at).not.toBeNull();

		// At the retry cap the row is kept but no send is attempted.
		const capped = await seedPushSubscription(f.workspace.id, f.member.id, {
			failureCount: 5,
		});
		const fetchMock = stubPushFetch(201);
		await resetRateLimits();
		await notifyIssueAssignment(pushCtx(f, f.owner.id, { role: "owner" }), {
			projectId: f.project.id,
			issueId: issue.id,
			assigneeIds: [f.member.id],
		});
		expect(endpointsCalled(fetchMock).includes(capped.endpoint)).toBe(false);
		expect(await subscriptionRow(capped.id)).not.toBeNull();

		// An expired browser subscription is retired without a send.
		const expired = await seedPushSubscription(f.workspace.id, f.member.id, {
			expirationTime: Date.now() - 1000,
		});
		const expiredFetch = stubPushFetch(201);
		await resetRateLimits();
		await notifyIssueAssignment(pushCtx(f, f.owner.id, { role: "owner" }), {
			projectId: f.project.id,
			issueId: issue.id,
			assigneeIds: [f.member.id],
		});
		expect(endpointsCalled(expiredFetch)).not.toContain(expired.endpoint);
		expect(await subscriptionRow(expired.id)).toBeNull();
	});
});
