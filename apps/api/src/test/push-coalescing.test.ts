import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { updateIssue } from "../services/issues";
import {
	MAX_PUSH_RECIPIENTS_PER_EVENT,
	MAX_PUSH_SUBSCRIPTIONS_PER_EVENT,
	notifyIssueAssignment,
	notifyIssueReply,
	PUSH_COALESCE_WINDOW_SECS,
} from "../services/push";
import { seedIssue, seedWorkspace } from "./helpers";
import {
	decryptPushBody,
	hubWithPresence,
	pushCtx,
	seedProjectMember,
	seedPushFixture,
	seedPushPreference,
	seedPushSubscription,
	stubPushFetch,
} from "./push-helpers";
import { resetRateLimits } from "./rate-limit-reset";

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

function endpointsCalled(fetchMock: ReturnType<typeof vi.fn>): string[] {
	return (fetchMock.mock.calls as unknown as Array<[string, RequestInit]>).map(([url]) => url);
}

describe("Push coalescing (RATE_LIMITER DO, user+issue window)", () => {
	it("sends once per recipient+issue inside the window, across kinds, and again for another issue or after the window", async () => {
		const f = await seedPushFixture();
		const issueA = await seedIssue(f.workspace.id, f.project.id, f.member.id, {
			title: "Coalesce A",
		});
		const issueB = await seedIssue(f.workspace.id, f.project.id, f.member.id, {
			title: "Coalesce B",
		});
		const device = await seedPushSubscription(f.workspace.id, f.member.id);
		const fetchMock = stubPushFetch(201);
		const ctx = pushCtx(f, f.owner.id, { role: "owner" });

		await notifyIssueAssignment(ctx, {
			projectId: f.project.id,
			issueId: issueA.id,
			assigneeIds: [f.member.id],
		});
		expect(endpointsCalled(fetchMock)).toEqual([device.endpoint]);

		// Repeated assignment and a reply for the same user+issue collapse.
		await notifyIssueAssignment(ctx, {
			projectId: f.project.id,
			issueId: issueA.id,
			assigneeIds: [f.member.id],
		});
		await notifyIssueReply(ctx, { projectId: f.project.id, issueId: issueA.id });
		expect(fetchMock).toHaveBeenCalledTimes(1);

		// A different issue is a different key.
		await notifyIssueAssignment(ctx, {
			projectId: f.project.id,
			issueId: issueB.id,
			assigneeIds: [f.member.id],
		});
		expect(fetchMock).toHaveBeenCalledTimes(2);

		// After the fixed window the original key sends again.
		const previousClock = env.RATE_LIMIT_TEST_NOW_MS;
		env.RATE_LIMIT_TEST_NOW_MS = String(Date.now() + (PUSH_COALESCE_WINDOW_SECS + 1) * 1000);
		try {
			await notifyIssueAssignment(ctx, {
				projectId: f.project.id,
				issueId: issueA.id,
				assigneeIds: [f.member.id],
			});
		} finally {
			env.RATE_LIMIT_TEST_NOW_MS = previousClock;
		}
		expect(fetchMock).toHaveBeenCalledTimes(3);
	});

	it("does not consume the cooldown for events without a device, muted, or presence-suppressed", async () => {
		const f = await seedPushFixture();
		const issue = await seedIssue(f.workspace.id, f.project.id, f.member.id, {
			title: "Not consumed",
		});
		const fetchMock = stubPushFetch(201);
		const ctx = pushCtx(f, f.owner.id, { role: "owner" });

		// No deliverable device: the event is not claimed.
		await notifyIssueAssignment(ctx, {
			projectId: f.project.id,
			issueId: issue.id,
			assigneeIds: [f.member.id],
		});
		expect(fetchMock).not.toHaveBeenCalled();
		const device = await seedPushSubscription(f.workspace.id, f.member.id);
		await notifyIssueAssignment(ctx, {
			projectId: f.project.id,
			issueId: issue.id,
			assigneeIds: [f.member.id],
		});
		expect(endpointsCalled(fetchMock)).toEqual([device.endpoint]);

		// Muted project: suppressed before claiming.
		await resetRateLimits();
		fetchMock.mockClear();
		const issue2 = await seedIssue(f.workspace.id, f.project.id, f.member.id, {
			title: "Muted",
		});
		await seedPushPreference(f.workspace.id, f.member.id, f.project.id, false);
		await notifyIssueAssignment(ctx, {
			projectId: f.project.id,
			issueId: issue2.id,
			assigneeIds: [f.member.id],
		});
		expect(fetchMock).not.toHaveBeenCalled();
		await seedPushPreference(f.workspace.id, f.member.id, f.project.id, true);
		await notifyIssueAssignment(ctx, {
			projectId: f.project.id,
			issueId: issue2.id,
			assigneeIds: [f.member.id],
		});
		expect(endpointsCalled(fetchMock)).toEqual([device.endpoint]);

		// Presence-suppressed: suppressed before claiming.
		await resetRateLimits();
		fetchMock.mockClear();
		const issue3 = await seedIssue(f.workspace.id, f.project.id, f.member.id, {
			title: "Reading",
		});
		const readingHub = hubWithPresence(true);
		await notifyIssueAssignment(
			pushCtx(f, f.owner.id, { role: "owner", hub: readingHub.namespace }),
			{
				projectId: f.project.id,
				issueId: issue3.id,
				assigneeIds: [f.member.id],
			}
		);
		expect(fetchMock).not.toHaveBeenCalled();
		await notifyIssueAssignment(ctx, {
			projectId: f.project.id,
			issueId: issue3.id,
			assigneeIds: [f.member.id],
		});
		expect(endpointsCalled(fetchMock)).toEqual([device.endpoint]);
	});

	it("fails open when no limiter capability is attached", async () => {
		const f = await seedPushFixture();
		const issue = await seedIssue(f.workspace.id, f.project.id, f.member.id, {
			title: "No capability",
		});
		await seedPushSubscription(f.workspace.id, f.member.id);
		const fetchMock = stubPushFetch(201);
		const ctx = pushCtx(f, f.owner.id, { role: "owner", coalesce: false });

		await notifyIssueAssignment(ctx, {
			projectId: f.project.id,
			issueId: issue.id,
			assigneeIds: [f.member.id],
		});
		await notifyIssueAssignment(ctx, {
			projectId: f.project.id,
			issueId: issue.id,
			assigneeIds: [f.member.id],
		});
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it("fails open when the limiter throws", async () => {
		const f = await seedPushFixture();
		const issue = await seedIssue(f.workspace.id, f.project.id, f.member.id, {
			title: "Limiter error",
		});
		await seedPushSubscription(f.workspace.id, f.member.id);
		const fetchMock = stubPushFetch(201);
		const ctx = pushCtx(f, f.owner.id, { role: "owner", coalesce: "error" });

		await notifyIssueAssignment(ctx, {
			projectId: f.project.id,
			issueId: issue.id,
			assigneeIds: [f.member.id],
		});
		await notifyIssueAssignment(ctx, {
			projectId: f.project.id,
			issueId: issue.id,
			assigneeIds: [f.member.id],
		});
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it("fails open when the RATE_LIMITER binding is missing", async () => {
		const f = await seedPushFixture();
		const issue = await seedIssue(f.workspace.id, f.project.id, f.member.id, {
			title: "Missing binding",
		});
		await seedPushSubscription(f.workspace.id, f.member.id);
		const fetchMock = stubPushFetch(201);
		const ctx = pushCtx(f, f.owner.id, { role: "owner" });
		const saved = env.RATE_LIMITER;
		env.RATE_LIMITER = undefined;
		try {
			await notifyIssueAssignment(ctx, {
				projectId: f.project.id,
				issueId: issue.id,
				assigneeIds: [f.member.id],
			});
			await notifyIssueAssignment(ctx, {
				projectId: f.project.id,
				issueId: issue.id,
				assigneeIds: [f.member.id],
			});
		} finally {
			env.RATE_LIMITER = saved;
		}
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});
});

describe("Assignment/reply dedupe in one updateIssue", () => {
	it("sends the new assignee only assignment and existing participants the reply", async () => {
		const f = await seedPushFixture();
		const creator = f.member;
		const newAssignee = await seedProjectMember(f.workspace.id, f.project.id);
		const creatorDevice = await seedPushSubscription(f.workspace.id, creator.id);
		const newAssigneeDevice = await seedPushSubscription(f.workspace.id, newAssignee.id);
		const issue = await seedIssue(f.workspace.id, f.project.id, creator.id, {
			title: "Dedupe update",
		});
		const fetchMock = stubPushFetch(201);

		// Coalescing disabled: the dedupe must come from the explicit exclusion.
		await updateIssue(pushCtx(f, f.owner.id, { role: "owner", coalesce: false }), issue.id, {
			assigneeIds: [newAssignee.id],
			comment: "assigned and commented",
		});

		const paired = (fetchMock.mock.calls as unknown as Array<[string, RequestInit]>).map(
			([url, init]) => ({ endpoint: url, init })
		);
		expect(paired).toHaveLength(2);
		const decrypted = await Promise.all(
			paired.map(async ({ endpoint, init }) => ({
				endpoint,
				payload: await decryptPushBody(init.body as Uint8Array),
			}))
		);
		expect(decrypted).toContainEqual({
			endpoint: newAssigneeDevice.endpoint,
			payload: { kind: "assignment", path: `/issues/view?id=${issue.id}` },
		});
		expect(decrypted).toContainEqual({
			endpoint: creatorDevice.endpoint,
			payload: { kind: "reply", path: `/issues/view?id=${issue.id}` },
		});
		expect(
			decrypted.some(
				(entry) =>
					entry.endpoint === newAssigneeDevice.endpoint &&
					(entry.payload as { kind?: string }).kind === "reply"
			)
		).toBe(false);
	});
});

describe("Device-eligible selection and round-robin allocation", () => {
	it("skips participants whose only devices are on another site before the recipient cap", async () => {
		const f = await seedPushFixture();
		const otherSite = await seedWorkspace(`other-site-${crypto.randomUUID().slice(0, 8)}`);
		const participants: string[] = [];
		for (let i = 0; i < 20; i++) {
			participants.push((await seedProjectMember(f.workspace.id, f.project.id)).id);
		}
		participants.sort();
		const deviceOwner = participants[participants.length - 1]!;
		// Every earlier sorted participant has a device, but only on another workspace/site.
		for (const id of participants.slice(0, -1)) {
			await seedPushSubscription(otherSite.id, id);
		}
		const device = await seedPushSubscription(f.workspace.id, deviceOwner);
		const issue = await seedIssue(f.workspace.id, f.project.id, f.owner.id, {
			title: "Later owner",
		});
		const fetchMock = stubPushFetch(201);

		await notifyIssueAssignment(pushCtx(f, f.owner.id, { role: "owner" }), {
			projectId: f.project.id,
			issueId: issue.id,
			assigneeIds: participants,
		});

		expect(endpointsCalled(fetchMock)).toEqual([device.endpoint]);
	});

	it("queries presence only for the selected device-eligible recipients", async () => {
		const f = await seedPushFixture();
		const participants: Array<{ id: string; endpoint: string }> = [];
		for (let i = 0; i < MAX_PUSH_RECIPIENTS_PER_EVENT + 3; i++) {
			const member = await seedProjectMember(f.workspace.id, f.project.id);
			const device = await seedPushSubscription(f.workspace.id, member.id);
			participants.push({ id: member.id, endpoint: device.endpoint });
		}
		participants.sort((a, b) => a.id.localeCompare(b.id));
		const issue = await seedIssue(f.workspace.id, f.project.id, f.owner.id, {
			title: "Presence scope",
		});
		const hub = hubWithPresence(false);
		const fetchMock = stubPushFetch(201);

		await notifyIssueAssignment(pushCtx(f, f.owner.id, { role: "owner", hub: hub.namespace }), {
			projectId: f.project.id,
			issueId: issue.id,
			assigneeIds: participants.map((p) => p.id),
		});

		const selected = participants.slice(0, MAX_PUSH_RECIPIENTS_PER_EVENT);
		expect(endpointsCalled(fetchMock).sort()).toEqual(selected.map((p) => p.endpoint).sort());
		const presenceCalls = hub.fetchMock.mock.calls.filter(([url]) =>
			String(url).endsWith("/presence")
		);
		expect(presenceCalls).toHaveLength(MAX_PUSH_RECIPIENTS_PER_EVENT);
	});

	it("allocates devices round-robin under the 15/25 caps so every selected recipient gets one", async () => {
		const f = await seedPushFixture();
		const memberIds: string[] = [];
		for (let i = 0; i < MAX_PUSH_RECIPIENTS_PER_EVENT; i++) {
			const member = await seedProjectMember(f.workspace.id, f.project.id);
			memberIds.push(member.id);
		}
		memberIds.sort();
		const recipients = memberIds.map((id, index) => ({
			id,
			deviceCount: index === 0 ? 8 : 2,
			endpoints: [] as string[],
		}));
		for (const recipient of recipients) {
			for (let i = 0; i < recipient.deviceCount; i++) {
				const endpoint = `https://fcm.googleapis.com/fcm/send/${recipient.id}-${i}`;
				recipient.endpoints.push(endpoint);
				await seedPushSubscription(f.workspace.id, recipient.id, { endpoint });
			}
		}
		const issue = await seedIssue(f.workspace.id, f.project.id, f.owner.id, {
			title: "Round robin",
		});
		const fetchMock = stubPushFetch(201);

		await notifyIssueAssignment(pushCtx(f, f.owner.id, { role: "owner" }), {
			projectId: f.project.id,
			issueId: issue.id,
			assigneeIds: recipients.map((r) => r.id),
		});

		const calls = endpointsCalled(fetchMock);
		expect(calls).toHaveLength(MAX_PUSH_SUBSCRIPTIONS_PER_EVENT);
		expect(new Set(calls).size).toBe(MAX_PUSH_SUBSCRIPTIONS_PER_EVENT);
		const endpointOwner = new Map<string, string>();
		for (const recipient of recipients) {
			for (const endpoint of recipient.endpoints) endpointOwner.set(endpoint, recipient.id);
		}
		const counts = new Map<string, number>();
		for (const endpoint of calls) {
			const owner = endpointOwner.get(endpoint);
			expect(owner).toBeTruthy();
			counts.set(owner!, (counts.get(owner!) ?? 0) + 1);
		}
		// First round gives every recipient one; the second round gives the first 10 a
		// second device. The early 8-device user gets 2, not 8, so nobody is starved.
		for (const [index, recipient] of recipients.entries()) {
			expect(counts.get(recipient.id), recipient.id).toBe(index < 10 ? 2 : 1);
		}
	});
});
