import { env, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PUBLIC_VIEWER_READ_ONLY } from "../auth/public-viewer";
import { ensureUserProvisioned } from "../services/provisioning";
import {
	checkPushSubscription,
	notifyIssueAssignment,
	notifyIssueReply,
	revokePushSubscriptions,
} from "../services/push";
import type { ServiceCtx } from "../services/types";
import { removeMember } from "../services/workspaces";
import {
	seedGroupGrant,
	seedIssue,
	seedMember,
	seedProject,
	seedProjectFixture,
	seedToken,
	seedUser,
	seedWorkspace,
} from "./helpers";
import {
	pushCtx,
	seedPushPreference,
	seedPushSubscription,
	stubPushFetch,
	subscriptionRow,
} from "./push-helpers";
import { resetRateLimits, seedRateLimitCounter } from "./rate-limit-reset";

function siteCtx(workspace: { id: string }, userId: string, role: "owner" | "member" = "owner") {
	return pushCtx({ workspace }, userId, { role });
}

async function seedAdminWorkspace() {
	const adminEmail = `deploy-admin-${crypto.randomUUID().slice(0, 8)}@example.test`;
	env.ADMIN_EMAILS = adminEmail;
	const base = await seedProjectFixture({ role: "owner", email: adminEmail });
	return {
		adminEmail,
		adminId: base.userId,
		workspace: { id: base.workspaceId, slug: base.slug },
		project: { id: base.projectId },
	};
}

async function seedTwoSiteTarget(
	targetEmail = `target-${crypto.randomUUID().slice(0, 8)}@example.com`
) {
	const base = await seedAdminWorkspace();
	const workspaceB = await seedWorkspace(`site-b-${crypto.randomUUID().slice(0, 8)}`);
	const projectB = await seedProject(workspaceB.id, "SITEB");
	await seedMember(workspaceB.id, base.adminId, "owner");
	const target = await seedUser(targetEmail);
	await seedMember(base.workspace.id, target.id, "member");
	await seedGroupGrant(base.workspace.id, target.id, base.project.id, "member");
	await seedMember(workspaceB.id, target.id, "member");
	await seedGroupGrant(workspaceB.id, target.id, projectB.id, "member");
	return {
		adminEmail: base.adminEmail,
		adminId: base.adminId,
		workspaceA: base.workspace,
		projectA: base.project,
		workspaceB,
		projectB,
		target,
		targetEmail,
	};
}

async function postRevoke(
	actorEmail: string | null,
	slug: string | null,
	body: unknown,
	extraHeaders: Record<string, string> = {}
): Promise<Response> {
	await resetRateLimits();
	env.DEV_USER_EMAIL = actorEmail ?? "";
	try {
		const headers: Record<string, string> = {
			"Content-Type": "application/json",
			...extraHeaders,
		};
		if (slug) headers["X-Workspace-Slug"] = slug;
		return await SELF.fetch("http://localhost/api/admin/push/revoke", {
			method: "POST",
			headers,
			body: JSON.stringify(body),
		});
	} finally {
		env.DEV_USER_EMAIL = "";
	}
}

function endpointsCalled(fetchMock: ReturnType<typeof vi.fn>): string[] {
	return (fetchMock.mock.calls as unknown as Array<[string, RequestInit]>).map(([url]) => url);
}

let previousAdminEmails: string | undefined;
let previousPublicReadOnly: string | undefined;
let previousDevUserEmail: string | undefined;

beforeEach(() => {
	previousAdminEmails = env.ADMIN_EMAILS;
	previousPublicReadOnly = env.PUBLIC_READ_ONLY;
	previousDevUserEmail = env.DEV_USER_EMAIL;
	env.DEV_USER_EMAIL = "";
});

afterEach(() => {
	env.ADMIN_EMAILS = previousAdminEmails;
	env.PUBLIC_READ_ONLY = previousPublicReadOnly;
	env.DEV_USER_EMAIL = previousDevUserEmail;
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("POST /api/admin/push/revoke — authorization", () => {
	it("returns 401 to an anonymous caller", async () => {
		const f = await seedTwoSiteTarget();
		const res = await postRevoke(null, f.workspaceA.slug, { email: f.targetEmail });
		expect(res.status).toBe(401);
	});

	it("returns 403 to the anonymous public read-only viewer", async () => {
		const f = await seedAdminWorkspace();
		env.PUBLIC_READ_ONLY = "true";
		const res = await postRevoke(null, f.workspace.slug, { email: "person@example.com" });
		expect(res.status).toBe(403);
		expect(await res.json()).toEqual({ error: PUBLIC_VIEWER_READ_ONLY });
	});

	it("returns 403 for API tokens even when the token belongs to a deployment admin", async () => {
		const f = await seedTwoSiteTarget();
		const token = await seedToken(f.workspaceA.id, f.adminId);
		const res = await postRevoke(
			null,
			f.workspaceA.slug,
			{ email: f.targetEmail },
			{ Authorization: `Bearer ${token}` }
		);
		expect(res.status).toBe(403);
		expect(((await res.json()) as { error: string }).error).toContain("signed-in browser session");
	});

	it("returns 403 for an OAuth-shaped agent context at the service layer", async () => {
		const f = await seedTwoSiteTarget();
		const baseCtx = siteCtx(f.workspaceA, f.adminId);
		const oauthCtx = {
			...baseCtx,
			authKind: "agent",
			auth: { kind: "agent", method: "oauth" },
			config: { deploymentAdmin: true },
		} as ServiceCtx;
		await expect(revokePushSubscriptions(oauthCtx, { email: f.targetEmail })).rejects.toMatchObject(
			{
				kind: "forbidden",
			}
		);
	});

	it("returns 403 to a workspace owner who is not a deployment admin", async () => {
		const ownerEmail = `owner-${crypto.randomUUID().slice(0, 8)}@example.com`;
		const owner = await seedProjectFixture({ role: "owner", email: ownerEmail });
		env.ADMIN_EMAILS = `other-admin-${crypto.randomUUID().slice(0, 8)}@example.com`;
		const res = await postRevoke(ownerEmail, owner.slug, { email: "person@example.com" });
		expect(res.status).toBe(403);
		expect(((await res.json()) as { error: string }).error).toContain("deployment admins");
	});

	it("requires a resolved workspace header", async () => {
		const f = await seedTwoSiteTarget();
		const res = await postRevoke(f.adminEmail, null, { email: f.targetEmail });
		expect(res.status).toBe(400);
		expect(((await res.json()) as { error: string }).error).toContain("X-Workspace-Slug");
	});

	it("allows a deployment admin in a human browser session", async () => {
		const f = await seedTwoSiteTarget();
		const device = await seedPushSubscription(f.workspaceA.id, f.target.id);
		const res = await postRevoke(f.adminEmail, f.workspaceA.slug, { email: f.targetEmail });
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ ok: true, revokedDevices: 1 });
		expect(await subscriptionRow(device.id)).toBeNull();
	});

	it("revokes a target in a workspace the deployment admin does not belong to", async () => {
		const adminEmail = `deploy-admin-${crypto.randomUUID().slice(0, 8)}@example.test`;
		env.ADMIN_EMAILS = adminEmail;
		const base = await seedProjectFixture({ role: "owner", email: adminEmail });
		// Provision the admin before workspace B exists; the cached marker means the
		// later request does not auto-grant ownership of B, so the admin stays a
		// non-member of B while calling from workspace A.
		await ensureUserProvisioned(env, { id: base.userId, email: adminEmail });
		const workspaceB = await seedWorkspace(`site-b-${crypto.randomUUID().slice(0, 8)}`);
		const projectB = await seedProject(workspaceB.id, "SITEB");
		const targetEmail = `target-${crypto.randomUUID().slice(0, 8)}@example.com`;
		const target = await seedUser(targetEmail);
		await seedMember(workspaceB.id, target.id, "member");
		await seedGroupGrant(workspaceB.id, target.id, projectB.id, "member");
		const targetDeviceB = await seedPushSubscription(workspaceB.id, target.id);
		const unrelated = await seedUser(`unrelated-${crypto.randomUUID().slice(0, 8)}@example.com`);
		await seedMember(workspaceB.id, unrelated.id, "member");
		await seedGroupGrant(workspaceB.id, unrelated.id, projectB.id, "member");
		const unrelatedDeviceB = await seedPushSubscription(workspaceB.id, unrelated.id);

		const adminInB = await env.DB.prepare(
			"SELECT 1 AS member FROM workspace_members WHERE workspace_id = ? AND user_id = ?"
		)
			.bind(workspaceB.id, base.userId)
			.first<{ member: number }>();
		expect(adminInB).toBeNull();

		const res = await postRevoke(adminEmail, base.slug, { email: targetEmail });
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ ok: true, revokedDevices: 1 });
		expect(await subscriptionRow(targetDeviceB.id)).toBeNull();
		expect(await subscriptionRow(unrelatedDeviceB.id)).not.toBeNull();
		const adminInBAfter = await env.DB.prepare(
			"SELECT 1 AS member FROM workspace_members WHERE workspace_id = ? AND user_id = ?"
		)
			.bind(workspaceB.id, base.userId)
			.first<{ member: number }>();
		expect(adminInBAfter).toBeNull();
	});

	it("rate-limits revocations per deployment-admin session", async () => {
		const f = await seedTwoSiteTarget();
		await resetRateLimits();
		await seedRateLimitCounter(`push:admin-revoke:${f.adminId}`, 30);
		env.DEV_USER_EMAIL = f.adminEmail;
		try {
			const res = await SELF.fetch("http://localhost/api/admin/push/revoke", {
				method: "POST",
				headers: { "Content-Type": "application/json", "X-Workspace-Slug": f.workspaceA.slug },
				body: JSON.stringify({ email: "person@example.com" }),
			});
			expect(res.status).toBe(429);
		} finally {
			env.DEV_USER_EMAIL = "";
		}
	});
});

describe("POST /api/admin/push/revoke — contract", () => {
	it("trims and matches the email case-insensitively, revokes every workspace device, and leaves preferences, memberships, tokens and other users alone", async () => {
		const f = await seedTwoSiteTarget(`Target-${crypto.randomUUID().slice(0, 8)}@Example.COM`);
		const deviceA = await seedPushSubscription(f.workspaceA.id, f.target.id);
		const deviceB = await seedPushSubscription(f.workspaceB.id, f.target.id);
		await seedPushPreference(f.workspaceA.id, f.target.id, f.projectA.id, false);
		await seedToken(f.workspaceA.id, f.target.id);
		const other = await seedUser(`other-${crypto.randomUUID().slice(0, 8)}@example.com`);
		await seedMember(f.workspaceA.id, other.id, "member");
		const otherDevice = await seedPushSubscription(f.workspaceA.id, other.id);

		const res = await postRevoke(f.adminEmail, f.workspaceA.slug, {
			email: `  ${f.targetEmail.toLowerCase()}  `,
		});
		expect(res.status).toBe(200);
		const body = (await res.json()) as { ok: boolean; revokedDevices: number };
		expect(body).toEqual({ ok: true, revokedDevices: 2 });
		expect(Object.keys(body).sort()).toEqual(["ok", "revokedDevices"]);

		expect(await subscriptionRow(deviceA.id)).toBeNull();
		expect(await subscriptionRow(deviceB.id)).toBeNull();
		expect(await subscriptionRow(otherDevice.id)).not.toBeNull();
		const prefs = await env.DB.prepare(
			"SELECT COUNT(*) AS n FROM push_project_preferences WHERE workspace_id = ? AND user_id = ?"
		)
			.bind(f.workspaceA.id, f.target.id)
			.first<{ n: number }>();
		expect(prefs?.n).toBe(1);
		const memberships = await env.DB.prepare(
			"SELECT COUNT(*) AS n FROM workspace_members WHERE user_id = ?"
		)
			.bind(f.target.id)
			.first<{ n: number }>();
		expect(memberships?.n).toBe(2);
		const tokens = await env.DB.prepare("SELECT COUNT(*) AS n FROM api_tokens WHERE user_id = ?")
			.bind(f.target.id)
			.first<{ n: number }>();
		expect(tokens?.n).toBe(1);
	});

	it("returns revokedDevices 0 for an unknown email and is idempotent for a known one", async () => {
		const f = await seedTwoSiteTarget();
		const unknownEmail = `nobody-${crypto.randomUUID().slice(0, 8)}@example.com`;
		for (let i = 0; i < 2; i++) {
			const res = await postRevoke(f.adminEmail, f.workspaceA.slug, { email: unknownEmail });
			expect(res.status).toBe(200);
			expect(await res.json()).toEqual({ ok: true, revokedDevices: 0 });
		}
		await seedPushSubscription(f.workspaceA.id, f.target.id);
		const first = await postRevoke(f.adminEmail, f.workspaceA.slug, { email: f.targetEmail });
		expect(await first.json()).toEqual({ ok: true, revokedDevices: 1 });
		const second = await postRevoke(f.adminEmail, f.workspaceA.slug, { email: f.targetEmail });
		expect(await second.json()).toEqual({ ok: true, revokedDevices: 0 });
	});

	it("revokes every case-variant user row matching the same email", async () => {
		const f = await seedAdminWorkspace();
		const suffix = crypto.randomUUID().slice(0, 8);
		const upperUser = await seedUser(`Alice-${suffix}@Example.COM`);
		const lowerUser = await seedUser(`alice-${suffix}@example.com`);
		const upperDevice = await seedPushSubscription(f.workspace.id, upperUser.id);
		const lowerDevice = await seedPushSubscription(f.workspace.id, lowerUser.id);
		const unrelated = await seedUser(`alice-${suffix}+other@example.com`);
		const unrelatedDevice = await seedPushSubscription(f.workspace.id, unrelated.id);

		const res = await postRevoke(f.adminEmail, f.workspace.slug, {
			email: `ALICE-${suffix.toUpperCase()}@EXAMPLE.COM`,
		});
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ ok: true, revokedDevices: 2 });
		expect(await subscriptionRow(upperDevice.id)).toBeNull();
		expect(await subscriptionRow(lowerDevice.id)).toBeNull();
		expect(await subscriptionRow(unrelatedDevice.id)).not.toBeNull();
	});

	it("returns 400 for an invalid email and does not revoke anything", async () => {
		const f = await seedTwoSiteTarget();
		const device = await seedPushSubscription(f.workspaceA.id, f.target.id);

		const invalid = await postRevoke(f.adminEmail, f.workspaceA.slug, {
			email: "not-an-email",
		});
		expect(invalid.status).toBe(400);
		const invalidBody = (await invalid.json()) as {
			error?: { fieldErrors?: Record<string, string[]> };
		};
		expect(invalidBody.error?.fieldErrors?.email).toBeTruthy();

		const missing = await postRevoke(f.adminEmail, f.workspaceA.slug, {});
		expect(missing.status).toBe(400);
		const extra = await postRevoke(f.adminEmail, f.workspaceA.slug, {
			email: f.targetEmail,
			extra: true,
		});
		expect(extra.status).toBe(400);
		expect(await subscriptionRow(device.id)).not.toBeNull();
	});
});

describe("Finding 6 — delivery boundaries with revocation", () => {
	it("still delivers when the recipient has no live browser or Access session", async () => {
		const f = await seedTwoSiteTarget();
		const device = await seedPushSubscription(f.workspaceA.id, f.target.id);
		const issue = await seedIssue(f.workspaceA.id, f.projectA.id, f.adminId, {
			title: "Session expired",
		});
		const fetchMock = stubPushFetch(201);

		// The recipient makes no request and carries no Access session; delivery depends
		// only on current membership, project visibility, preferences and device rows.
		await resetRateLimits();
		await notifyIssueAssignment(siteCtx(f.workspaceA, f.adminId), {
			projectId: f.projectA.id,
			issueId: issue.id,
			assigneeIds: [f.target.id],
		});

		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(endpointsCalled(fetchMock)).toEqual([device.endpoint]);
	});

	it("project-only removal stops that project while another project and workspace keep delivering", async () => {
		const f = await seedTwoSiteTarget();
		const otherProject = await seedProject(f.workspaceA.id, "OTHERA");
		await seedGroupGrant(f.workspaceA.id, f.target.id, otherProject.id, "member");
		const deviceA = await seedPushSubscription(f.workspaceA.id, f.target.id);
		const deviceB = await seedPushSubscription(f.workspaceB.id, f.target.id);
		await env.DB.prepare(
			`DELETE FROM group_project_grants
			  WHERE project_id = ?
			    AND group_id IN (SELECT group_id FROM user_group_members WHERE user_id = ?)`
		)
			.bind(f.projectA.id, f.target.id)
			.run();
		const issueA = await seedIssue(f.workspaceA.id, f.projectA.id, f.adminId);
		const issueOther = await seedIssue(f.workspaceA.id, otherProject.id, f.adminId);
		const issueB = await seedIssue(f.workspaceB.id, f.projectB.id, f.adminId);
		const fetchMock = stubPushFetch(201);
		const ctxA = siteCtx(f.workspaceA, f.adminId);
		const ctxB = siteCtx(f.workspaceB, f.adminId);

		await resetRateLimits();
		await notifyIssueAssignment(ctxA, {
			projectId: f.projectA.id,
			issueId: issueA.id,
			assigneeIds: [f.target.id],
		});
		expect(endpointsCalled(fetchMock)).toEqual([]);

		await resetRateLimits();
		await notifyIssueAssignment(ctxA, {
			projectId: otherProject.id,
			issueId: issueOther.id,
			assigneeIds: [f.target.id],
		});
		expect(endpointsCalled(fetchMock)).toEqual([deviceA.endpoint]);

		await resetRateLimits();
		await notifyIssueAssignment(ctxB, {
			projectId: f.projectB.id,
			issueId: issueB.id,
			assigneeIds: [f.target.id],
		});
		expect(endpointsCalled(fetchMock)).toEqual([deviceA.endpoint, deviceB.endpoint]);
	});

	it("workspace removal deletes only that workspace's device while another workspace keeps delivering", async () => {
		const f = await seedTwoSiteTarget();
		const deviceA = await seedPushSubscription(f.workspaceA.id, f.target.id);
		const deviceB = await seedPushSubscription(f.workspaceB.id, f.target.id);

		await removeMember(siteCtx(f.workspaceA, f.adminId), f.target.id);
		expect(await subscriptionRow(deviceA.id)).toBeNull();
		expect(await subscriptionRow(deviceB.id)).not.toBeNull();

		const issueA = await seedIssue(f.workspaceA.id, f.projectA.id, f.adminId);
		const issueB = await seedIssue(f.workspaceB.id, f.projectB.id, f.adminId);
		const fetchMock = stubPushFetch(201);

		await resetRateLimits();
		await notifyIssueAssignment(siteCtx(f.workspaceA, f.adminId), {
			projectId: f.projectA.id,
			issueId: issueA.id,
			assigneeIds: [f.target.id],
		});
		expect(endpointsCalled(fetchMock)).toEqual([]);

		await resetRateLimits();
		await notifyIssueAssignment(siteCtx(f.workspaceB, f.adminId), {
			projectId: f.projectB.id,
			issueId: issueB.id,
			assigneeIds: [f.target.id],
		});
		expect(endpointsCalled(fetchMock)).toEqual([deviceB.endpoint]);
	});

	it("deployment-admin revocation removes both workspace devices; later assignment and reply events send nothing and checks are not owned", async () => {
		const f = await seedTwoSiteTarget();
		const deviceA = await seedPushSubscription(f.workspaceA.id, f.target.id);
		const deviceB = await seedPushSubscription(f.workspaceB.id, f.target.id);
		const result = await postRevoke(f.adminEmail, f.workspaceA.slug, { email: f.targetEmail });
		expect(result.status).toBe(200);
		expect(await result.json()).toEqual({ ok: true, revokedDevices: 2 });
		expect(await subscriptionRow(deviceA.id)).toBeNull();
		expect(await subscriptionRow(deviceB.id)).toBeNull();

		// The action stops push delivery, not the person's memberships or other data.
		const memberships = await env.DB.prepare(
			"SELECT COUNT(*) AS n FROM workspace_members WHERE user_id = ?"
		)
			.bind(f.target.id)
			.first<{ n: number }>();
		expect(memberships?.n).toBe(2);

		const issueA = await seedIssue(f.workspaceA.id, f.projectA.id, f.target.id);
		const issueB = await seedIssue(f.workspaceB.id, f.projectB.id, f.target.id);
		const fetchMock = stubPushFetch(201);
		const ctxA = siteCtx(f.workspaceA, f.adminId);
		const ctxB = siteCtx(f.workspaceB, f.adminId);

		await resetRateLimits();
		await notifyIssueAssignment(ctxA, {
			projectId: f.projectA.id,
			issueId: issueA.id,
			assigneeIds: [f.target.id],
		});
		await resetRateLimits();
		await notifyIssueReply(ctxA, { projectId: f.projectA.id, issueId: issueA.id });
		await resetRateLimits();
		await notifyIssueAssignment(ctxB, {
			projectId: f.projectB.id,
			issueId: issueB.id,
			assigneeIds: [f.target.id],
		});
		await resetRateLimits();
		await notifyIssueReply(ctxB, { projectId: f.projectB.id, issueId: issueB.id });
		expect(fetchMock).not.toHaveBeenCalled();

		expect(
			await checkPushSubscription(siteCtx(f.workspaceA, f.target.id, "member"), {
				endpoint: deviceA.endpoint,
			})
		).toEqual({ owned: false, deliveryPaused: false });
		expect(
			await checkPushSubscription(siteCtx(f.workspaceB, f.target.id, "member"), {
				endpoint: deviceB.endpoint,
			})
		).toEqual({ owned: false, deliveryPaused: false });
	});
});
