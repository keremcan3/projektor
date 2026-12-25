import { env, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deleteProject } from "../services/projects";
import {
	checkPushSubscription,
	MAX_PUSH_DEVICES_PER_USER,
	notifyIssueAssignment,
	registerPushSubscription,
	removePushSubscription,
} from "../services/push";
import type { ServiceCtx } from "../services/types";
import { deleteWorkspace, removeMember } from "../services/workspaces";
import {
	authHeaders,
	seedGroupGrant,
	seedIssue,
	seedMember,
	seedProject,
	seedToken,
	seedUser,
	seedUserToken,
	seedWorkspace,
} from "./helpers";
import {
	pushCtx,
	seedProjectMember,
	seedPushFixture,
	seedPushPreference,
	seedPushSubscription,
	stubPushFetch,
	subscriptionRow,
	UA_AUTH,
	UA_PUBLIC,
} from "./push-helpers";
import { resetRateLimits, seedRateLimitCounter } from "./rate-limit-reset";

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

const subscriptionBody = (endpoint: string, expirationTime: number | null = null) => ({
	endpoint,
	expirationTime,
	keys: { p256dh: UA_PUBLIC, auth: UA_AUTH },
});

async function humanFetch(
	path: string,
	email: string,
	slug: string | null,
	init: RequestInit = {},
	opts?: Readonly<{ resetLimiter?: boolean }>
): Promise<Response> {
	if (opts?.resetLimiter !== false) await resetRateLimits();
	env.DEV_USER_EMAIL = email;
	try {
		const headers: Record<string, string> = {
			"Content-Type": "application/json",
			...((init.headers as Record<string, string> | undefined) ?? {}),
		};
		if (slug) headers["X-Workspace-Slug"] = slug;
		return await SELF.fetch(`http://localhost${path}`, { ...init, headers });
	} finally {
		env.DEV_USER_EMAIL = "";
	}
}

async function json<T = Record<string, unknown>>(res: Response): Promise<T> {
	return (await res.json()) as T;
}

describe("POST /api/push/subscriptions (human browser session only)", () => {
	it("rejects unauthenticated callers, API tokens and missing workspace headers", async () => {
		const f = await seedPushFixture();
		const body = JSON.stringify(subscriptionBody("https://fcm.googleapis.com/fcm/send/abc"));

		const anonymous = await SELF.fetch("http://localhost/api/push/subscriptions", {
			method: "POST",
			headers: { "X-Workspace-Slug": f.slug, "Content-Type": "application/json" },
			body,
		});
		expect(anonymous.status).toBe(401);

		await resetRateLimits();
		const token = await seedToken(f.workspace.id, f.owner.id);
		const tokenRes = await SELF.fetch("http://localhost/api/push/subscriptions", {
			method: "POST",
			headers: authHeaders(token, f.slug),
			body,
		});
		expect(tokenRes.status).toBe(403);
		expect((await json<{ error: string }>(tokenRes)).error).toContain("signed-in browser session");

		const missingWorkspace = await humanFetch("/api/push/subscriptions", f.member.email, null, {
			method: "POST",
			body,
		});
		expect(missingWorkspace.status).toBe(400);
		expect((await json<{ error: string }>(missingWorkspace)).error).toContain("X-Workspace-Slug");

		const unknownWorkspace = await humanFetch(
			"/api/push/subscriptions",
			f.member.email,
			`missing-${crypto.randomUUID().slice(0, 8)}`,
			{ method: "POST", body }
		);
		expect(unknownWorkspace.status).toBe(404);

		const nonMember = await humanFetch(
			"/api/push/subscriptions",
			`stranger-${crypto.randomUUID().slice(0, 8)}@example.com`,
			f.slug,
			{ method: "POST", body }
		);
		expect(nonMember.status).toBe(403);
	});

	it("keeps the browser CSRF boundary: a cross-origin preflight is not allowed", async () => {
		const res = await SELF.fetch("http://localhost/api/push/subscriptions", {
			method: "OPTIONS",
			headers: {
				Origin: "https://attacker.example",
				"Access-Control-Request-Method": "POST",
				"Access-Control-Request-Headers": "content-type,x-workspace-slug",
			},
		});
		expect(res.headers.get("access-control-allow-origin")).toBeNull();
	});

	it("registers, re-registers, checks and removes only the session user's device", async () => {
		const f = await seedPushFixture();
		const endpoint = "https://fcm.googleapis.com/fcm/send/lifecycle";

		const created = await humanFetch("/api/push/subscriptions", f.member.email, f.slug, {
			method: "POST",
			body: JSON.stringify(subscriptionBody(endpoint)),
		});
		expect(created.status).toBe(200);
		expect(await json(created)).toEqual({ ok: true });
		const rows = await env.DB.prepare("SELECT * FROM push_subscriptions WHERE endpoint = ?")
			.bind(endpoint)
			.all<{
				id: string;
				workspace_id: string;
				user_id: string;
				p256dh: string;
				auth: string;
				expiration_time: number | null;
			}>();
		expect(rows.results).toHaveLength(1);
		expect(rows.results[0]).toMatchObject({
			workspace_id: f.workspace.id,
			user_id: f.member.id,
			p256dh: UA_PUBLIC,
			auth: UA_AUTH,
			expiration_time: null,
		});

		// Same endpoint + same user updates in place (still one row).
		const updated = await humanFetch("/api/push/subscriptions", f.member.email, f.slug, {
			method: "POST",
			body: JSON.stringify(subscriptionBody(endpoint, 1_900_000_000_000)),
		});
		expect(updated.status).toBe(200);
		const afterUpdate = await env.DB.prepare("SELECT * FROM push_subscriptions WHERE endpoint = ?")
			.bind(endpoint)
			.all<{ expiration_time: number | null; failure_count: number }>();
		expect(afterUpdate.results).toHaveLength(1);
		expect(afterUpdate.results[0]).toMatchObject({ expiration_time: 1_900_000_000_000 });

		// Another signed-in user cannot claim the same endpoint.
		const hijack = await humanFetch("/api/push/subscriptions", f.other.email, f.slug, {
			method: "POST",
			body: JSON.stringify(subscriptionBody(endpoint)),
		});
		expect(hijack.status).toBe(409);
		expect((await json<{ error: string }>(hijack)).error).toContain("another user");

		const owned = await humanFetch("/api/push/subscriptions/check", f.member.email, f.slug, {
			method: "POST",
			body: JSON.stringify({ endpoint }),
		});
		expect(await json(owned)).toEqual({ owned: true, deliveryPaused: false });
		const notOwned = await humanFetch("/api/push/subscriptions/check", f.other.email, f.slug, {
			method: "POST",
			body: JSON.stringify({ endpoint }),
		});
		const notOwnedBody = await json(notOwned);
		expect(notOwnedBody).toEqual({ owned: false, deliveryPaused: false });
		expect(Object.keys(notOwnedBody)).toEqual(["owned", "deliveryPaused"]);

		// Removing as someone else is a no-op for the owner's row.
		const foreignRemove = await humanFetch(
			"/api/push/subscriptions/remove",
			f.other.email,
			f.slug,
			{
				method: "POST",
				body: JSON.stringify({ endpoint }),
			}
		);
		expect(await json(foreignRemove)).toEqual({ ok: true });
		expect(
			await env.DB.prepare("SELECT id FROM push_subscriptions WHERE endpoint = ?")
				.bind(endpoint)
				.first()
		).not.toBeNull();

		const removed = await humanFetch("/api/push/subscriptions/remove", f.member.email, f.slug, {
			method: "POST",
			body: JSON.stringify({ endpoint }),
		});
		expect(await json(removed)).toEqual({ ok: true });
		expect(
			await env.DB.prepare("SELECT id FROM push_subscriptions WHERE endpoint = ?")
				.bind(endpoint)
				.first()
		).toBeNull();
		const checkAfterRemove = await humanFetch(
			"/api/push/subscriptions/check",
			f.member.email,
			f.slug,
			{ method: "POST", body: JSON.stringify({ endpoint }) }
		);
		expect(await json(checkAfterRemove)).toEqual({ owned: false, deliveryPaused: false });
	});

	it("rejects disallowed endpoints, malformed keys and oversized bodies", async () => {
		const f = await seedPushFixture();
		const disallowed = await humanFetch("/api/push/subscriptions", f.member.email, f.slug, {
			method: "POST",
			body: JSON.stringify(subscriptionBody("https://evil.example.com/push/abc")),
		});
		expect(disallowed.status).toBe(400);
		const disallowedBody = await json<{ error: { fieldErrors: Record<string, string[]> } }>(
			disallowed
		);
		expect(disallowedBody.error.fieldErrors.endpoint).toBeTruthy();

		const badKeys = await humanFetch("/api/push/subscriptions", f.member.email, f.slug, {
			method: "POST",
			body: JSON.stringify({
				endpoint: "https://fcm.googleapis.com/fcm/send/abc",
				keys: { p256dh: UA_PUBLIC, auth: "AAAA" },
			}),
		});
		expect(badKeys.status).toBe(400);

		const offCurve = await humanFetch("/api/push/subscriptions", f.member.email, f.slug, {
			method: "POST",
			body: JSON.stringify({
				endpoint: "https://fcm.googleapis.com/fcm/send/abc",
				keys: { p256dh: "A".repeat(86), auth: UA_AUTH },
			}),
		});
		expect(offCurve.status).toBe(400);

		const tooLarge = await humanFetch("/api/push/subscriptions", f.member.email, f.slug, {
			method: "POST",
			body: JSON.stringify({
				...subscriptionBody("https://fcm.googleapis.com/fcm/send/abc"),
				padding: "x".repeat(5000),
			}),
		});
		expect(tooLarge.status).toBe(413);

		const rows = await env.DB.prepare(
			"SELECT COUNT(*) AS n FROM push_subscriptions WHERE user_id = ?"
		)
			.bind(f.member.id)
			.first<{ n: number }>();
		expect(rows?.n).toBe(0);
	});

	it("enforces the per-user device cap but allows re-registering an existing device", async () => {
		const f = await seedPushFixture();
		const existing = [];
		for (let i = 0; i < MAX_PUSH_DEVICES_PER_USER; i++) {
			existing.push(
				await seedPushSubscription(f.workspace.id, f.member.id, {
					failureCount: i === 0 ? 2 : 0,
				})
			);
		}
		const ctx = pushCtx(f, f.member.id, { role: "member" });
		await expect(
			registerPushSubscription(ctx, subscriptionBody("https://fcm.googleapis.com/fcm/send/ninth"))
		).rejects.toMatchObject({ kind: "conflict" });
		await expect(
			registerPushSubscription(ctx, subscriptionBody(existing[0]!.endpoint))
		).resolves.toEqual({ ok: true });
		expect((await subscriptionRow(existing[0]!.id))?.failure_count).toBe(0);
	});

	it("refuses API-token and public-viewer callers at the service layer too", async () => {
		const f = await seedPushFixture();
		const agent = pushCtx(f, f.owner.id, { role: "owner", authKind: "agent" });
		await expect(
			registerPushSubscription(agent, subscriptionBody("https://fcm.googleapis.com/fcm/send/abc"))
		).rejects.toMatchObject({ kind: "forbidden" });
		const publicCtx = {
			...pushCtx(f, f.member.id, { role: "member" }),
			auth: { kind: "human", method: "public" },
		} as ServiceCtx;
		await expect(
			registerPushSubscription(
				publicCtx,
				subscriptionBody("https://fcm.googleapis.com/fcm/send/abc")
			)
		).rejects.toMatchObject({ kind: "forbidden" });
		await expect(
			checkPushSubscription(publicCtx, { endpoint: "https://fcm.googleapis.com/fcm/send/abc" })
		).rejects.toMatchObject({ kind: "forbidden" });
		await expect(
			removePushSubscription(publicCtx, { endpoint: "https://fcm.googleapis.com/fcm/send/abc" })
		).rejects.toMatchObject({ kind: "forbidden" });
	});

	it("binds an endpoint to one signed-in user across workspaces", async () => {
		const f = await seedPushFixture();
		const endpoint = "https://fcm.googleapis.com/fcm/send/shared-browser";
		const registered = await humanFetch("/api/push/subscriptions", f.member.email, f.slug, {
			method: "POST",
			body: JSON.stringify(subscriptionBody(endpoint)),
		});
		expect(registered.status).toBe(200);

		const otherWorkspace = await seedWorkspace(`other-${crypto.randomUUID().slice(0, 8)}`);
		const otherUser = await seedUser(`shared-${crypto.randomUUID().slice(0, 8)}@example.com`);
		await seedMember(otherWorkspace.id, otherUser.id, "member");
		const otherRegistered = await humanFetch(
			"/api/push/subscriptions",
			otherUser.email,
			otherWorkspace.slug,
			{ method: "POST", body: JSON.stringify(subscriptionBody(endpoint)) }
		);
		expect(otherRegistered.status).toBe(409);
	});

	it("rate-limits writes per signed-in user", async () => {
		const f = await seedPushFixture();
		await seedRateLimitCounter(`push:register:${f.member.id}`, 30);
		const res = await humanFetch(
			"/api/push/subscriptions",
			f.member.email,
			f.slug,
			{
				method: "POST",
				body: JSON.stringify(subscriptionBody("https://fcm.googleapis.com/fcm/send/abc")),
			},
			{ resetLimiter: false }
		);
		expect(res.status).toBe(429);
	});
});

describe("Push project preferences", () => {
	it("lists visible projects with default enabled=true and only the caller's switch", async () => {
		const f = await seedPushFixture();
		const hidden = await seedProject(f.workspace.id, "HIDE");

		const memberList = await humanFetch("/api/push/preferences", f.member.email, f.slug);
		expect(memberList.status).toBe(200);
		const memberBody = await json<{
			projects: Array<{ id: string; key: string; name: string; enabled: boolean }>;
		}>(memberList);
		expect(memberBody.projects).toEqual([
			{ id: f.project.id, key: "PUSH", name: "Test Project", enabled: true },
		]);

		const ownerList = await humanFetch("/api/push/preferences", f.owner.email, f.slug);
		const ownerBody = await json<{ projects: Array<{ id: string; enabled: boolean }> }>(ownerList);
		expect(ownerBody.projects.map((p) => p.id).sort()).toEqual([f.project.id, hidden.id].sort());
		expect(ownerBody.projects.every((p) => p.enabled)).toBe(true);

		const off = await humanFetch(`/api/push/preferences/${f.project.id}`, f.member.email, f.slug, {
			method: "PUT",
			body: JSON.stringify({ enabled: false }),
		});
		expect(off.status).toBe(200);
		expect(await json(off)).toEqual({ ok: true });
		const after = await json<{ projects: Array<{ id: string; enabled: boolean }> }>(
			await humanFetch("/api/push/preferences", f.member.email, f.slug)
		);
		expect(after.projects).toEqual([
			{ id: f.project.id, key: "PUSH", name: "Test Project", enabled: false },
		]);
		// The owner's default is untouched: preferences are personal.
		const ownerAfter = await json<{ projects: Array<{ id: string; enabled: boolean }> }>(
			await humanFetch("/api/push/preferences", f.owner.email, f.slug)
		);
		expect(ownerAfter.projects.find((p) => p.id === f.project.id)?.enabled).toBe(true);
	});

	it("404s invisible and cross-workspace projects and needs no write permission", async () => {
		const f = await seedPushFixture();
		const hidden = await seedProject(f.workspace.id, "HIDE");
		const viewer = await seedProjectMember(f.workspace.id, f.project.id, "viewer");

		const hiddenRes = await humanFetch(
			`/api/push/preferences/${hidden.id}`,
			f.member.email,
			f.slug,
			{ method: "PUT", body: JSON.stringify({ enabled: false }) }
		);
		expect(hiddenRes.status).toBe(404);

		const viewerRes = await humanFetch(
			`/api/push/preferences/${f.project.id}`,
			viewer.email,
			f.slug,
			{ method: "PUT", body: JSON.stringify({ enabled: false }) }
		);
		expect(viewerRes.status).toBe(200);

		const otherWorkspace = await seedWorkspace(`other-${crypto.randomUUID().slice(0, 8)}`);
		const otherProject = await seedProject(otherWorkspace.id, "OTHER");
		const crossWorkspace = await humanFetch(
			`/api/push/preferences/${otherProject.id}`,
			f.owner.email,
			f.slug,
			{ method: "PUT", body: JSON.stringify({ enabled: false }) }
		);
		expect(crossWorkspace.status).toBe(404);

		const invalid = await humanFetch(
			`/api/push/preferences/${f.project.id}`,
			f.member.email,
			f.slug,
			{ method: "PUT", body: JSON.stringify({ enabled: "no" }) }
		);
		expect(invalid.status).toBe(400);
	});

	it("rejects API tokens on the preferences endpoints", async () => {
		const f = await seedPushFixture();
		await resetRateLimits();
		const token = await seedToken(f.workspace.id, f.owner.id);
		const res = await SELF.fetch("http://localhost/api/push/preferences", {
			headers: authHeaders(token, f.slug),
		});
		expect(res.status).toBe(403);
	});
});

describe("Push cleanup on member, project and workspace deletion", () => {
	it("removes the removed member's preferences and devices for that workspace, keeping other workspaces", async () => {
		const f = await seedPushFixture();
		const target = await seedProjectMember(f.workspace.id, f.project.id, "member");
		const deviceA = await seedPushSubscription(f.workspace.id, target.id);
		await seedPushPreference(f.workspace.id, target.id, f.project.id, false);

		const otherWorkspace = await seedWorkspace(`other-${crypto.randomUUID().slice(0, 8)}`);
		const otherProject = await seedProject(otherWorkspace.id, "OTHER");
		await seedMember(otherWorkspace.id, target.id, "member");
		await seedGroupGrant(otherWorkspace.id, target.id, otherProject.id, "member");
		const deviceB = await seedPushSubscription(otherWorkspace.id, target.id);
		await seedPushPreference(otherWorkspace.id, target.id, otherProject.id, false);

		await removeMember(pushCtx(f, f.owner.id, { role: "owner" }), target.id);

		expect(await subscriptionRow(deviceA.id)).toBeNull();
		expect(await subscriptionRow(deviceB.id)).not.toBeNull();
		const prefs = await env.DB.prepare(
			"SELECT COUNT(*) AS n FROM push_project_preferences WHERE workspace_id = ? AND user_id = ?"
		)
			.bind(f.workspace.id, target.id)
			.first<{ n: number }>();
		expect(prefs?.n).toBe(0);
		const otherPrefs = await env.DB.prepare(
			"SELECT COUNT(*) AS n FROM push_project_preferences WHERE workspace_id = ? AND user_id = ?"
		)
			.bind(otherWorkspace.id, target.id)
			.first<{ n: number }>();
		expect(otherPrefs?.n).toBe(1);
	});

	it("removes all remaining devices when the last membership is removed", async () => {
		const f = await seedPushFixture();
		const target = await seedProjectMember(f.workspace.id, f.project.id);
		const deviceA = await seedPushSubscription(f.workspace.id, target.id);
		const otherWorkspace = await seedWorkspace(`other-${crypto.randomUUID().slice(0, 8)}`);
		const staleDevice = await seedPushSubscription(otherWorkspace.id, target.id);

		await removeMember(pushCtx(f, f.owner.id, { role: "owner" }), target.id);

		expect(await subscriptionRow(deviceA.id)).toBeNull();
		expect(await subscriptionRow(staleDevice.id)).toBeNull();
	});

	it("refused last-owner removal deletes no preferences or devices", async () => {
		const f = await seedPushFixture();
		const device = await seedPushSubscription(f.workspace.id, f.owner.id);
		await seedPushPreference(f.workspace.id, f.owner.id, f.project.id, false);

		await expect(
			removeMember(pushCtx(f, f.member.id, { role: "owner" }), f.owner.id)
		).rejects.toMatchObject({ kind: "conflict" });

		expect(await subscriptionRow(device.id)).not.toBeNull();
		const prefs = await env.DB.prepare(
			"SELECT COUNT(*) AS n FROM push_project_preferences WHERE workspace_id = ? AND user_id = ?"
		)
			.bind(f.workspace.id, f.owner.id)
			.first<{ n: number }>();
		expect(prefs?.n).toBe(1);
	});

	it("removes project preferences when a project is deleted, leaving devices intact", async () => {
		const f = await seedPushFixture();
		const extra = await seedProject(f.workspace.id, "EXTRA");
		await seedPushPreference(f.workspace.id, f.member.id, extra.id, false);
		const device = await seedPushSubscription(f.workspace.id, f.member.id);

		await deleteProject(pushCtx(f, f.owner.id, { role: "owner" }), extra.id);

		const prefs = await env.DB.prepare(
			"SELECT COUNT(*) AS n FROM push_project_preferences WHERE workspace_id = ? AND project_id = ?"
		)
			.bind(f.workspace.id, extra.id)
			.first<{ n: number }>();
		expect(prefs?.n).toBe(0);
		expect(await subscriptionRow(device.id)).not.toBeNull();
	});

	it("removes workspace subscriptions and preferences when a workspace is deleted", async () => {
		const workspace = await seedWorkspace(`del-${crypto.randomUUID().slice(0, 8)}`);
		const owner = await seedUser(`del-owner-${crypto.randomUUID().slice(0, 8)}@example.com`);
		await seedMember(workspace.id, owner.id, "owner");
		const subscription = await seedPushSubscription(workspace.id, owner.id);
		// deleteWorkspace refuses while the workspace has projects, so the preference row
		// points at a project in another workspace — the workspace sweep must still remove
		// it by workspace_id.
		const otherWorkspace = await seedWorkspace(`other-${crypto.randomUUID().slice(0, 8)}`);
		const otherProject = await seedProject(otherWorkspace.id, "OTHER");
		await seedPushPreference(workspace.id, owner.id, otherProject.id, false);
		const otherDevice = await seedPushSubscription(otherWorkspace.id, owner.id);

		const ctx: ServiceCtx = {
			db: env.DB,
			kv: env.KV,
			r2: env.R2,
			workspaceId: workspace.id,
			userId: owner.id,
			role: "owner",
			authKind: "human",
			auth: { kind: "human", method: "dev" },
		} as ServiceCtx;
		await deleteWorkspace(ctx, workspace.slug, "projektor");

		expect(await subscriptionRow(subscription.id)).toBeNull();
		expect(await subscriptionRow(otherDevice.id)).not.toBeNull();
		const prefs = await env.DB.prepare(
			"SELECT COUNT(*) AS n FROM push_project_preferences WHERE workspace_id = ?"
		)
			.bind(workspace.id)
			.first<{ n: number }>();
		expect(prefs?.n).toBe(0);
	});
});

describe("Push click access boundary after a cross-site registration (finding 2)", () => {
	it("delivers on site B, then returns 404 for both workspace headers after project access is revoked", async () => {
		const f = await seedPushFixture();
		const siteB = await seedWorkspace(`site-b-${crypto.randomUUID().slice(0, 8)}`);
		const projectB = await seedProject(siteB.id, "SITEB");
		const ownerB = await seedUser(`owner-b-${crypto.randomUUID().slice(0, 8)}@example.com`);
		await seedMember(siteB.id, ownerB.id, "owner");
		await seedMember(siteB.id, f.member.id, "member");
		await seedGroupGrant(siteB.id, f.member.id, projectB.id, "member");
		const issue = await seedIssue(siteB.id, projectB.id, ownerB.id, {
			title: "Site B secret title",
		});
		const deviceB = await seedPushSubscription(siteB.id, f.member.id);
		const token = await seedUserToken(f.member.id);
		const ctxB = pushCtx({ workspace: { id: siteB.id } }, ownerB.id, { role: "owner" });

		await resetRateLimits();
		const first = await SELF.fetch(`http://localhost/api/issues/${issue.id}`, {
			headers: { Authorization: `Bearer ${token}`, "X-Workspace-Slug": siteB.slug },
		});
		expect(first.status).toBe(200);
		expect(((await first.json()) as { title: string }).title).toBe("Site B secret title");
		const etag = first.headers.get("etag");

		// Before access loss, site B's device receives the site B event.
		const fetchMock = stubPushFetch(201);
		await notifyIssueAssignment(ctxB, {
			projectId: projectB.id,
			issueId: issue.id,
			assigneeIds: [f.member.id],
		});
		expect(fetchMock.mock.calls[0]![0]).toBe(deviceB.endpoint);

		await env.DB.prepare(
			"DELETE FROM group_project_grants WHERE project_id = ? AND group_id IN (SELECT group_id FROM user_group_members WHERE user_id = ?)"
		)
			.bind(projectB.id, f.member.id)
			.run();

		// Clicking the notification re-reads the issue with the B site header. The old
		// ETag must not turn that into a cached 200/304, and no title may leak.
		await resetRateLimits();
		const bHeaders: Record<string, string> = {
			Authorization: `Bearer ${token}`,
			"X-Workspace-Slug": siteB.slug,
		};
		if (etag) bHeaders["If-None-Match"] = etag;
		const deniedB = await SELF.fetch(`http://localhost/api/issues/${issue.id}`, {
			headers: bHeaders,
		});
		expect(deniedB.status).toBe(404);
		expect(await deniedB.text()).not.toContain("Site B secret title");

		// The same issue fetched under site A is also not available there.
		await resetRateLimits();
		const deniedA = await SELF.fetch(`http://localhost/api/issues/${issue.id}`, {
			headers: { Authorization: `Bearer ${token}`, "X-Workspace-Slug": f.slug },
		});
		expect(deniedA.status).toBe(404);
		expect(await deniedA.text()).not.toContain("Site B secret title");

		// The issue itself still exists in B; only the access boundary changed.
		const still = await env.DB.prepare("SELECT title FROM issues WHERE id = ?")
			.bind(issue.id)
			.first<{ title: string }>();
		expect(still?.title).toBe("Site B secret title");

		// Later site B events for the same user deliver nothing after access is revoked.
		fetchMock.mockClear();
		await notifyIssueAssignment(ctxB, {
			projectId: projectB.id,
			issueId: crypto.randomUUID(),
			assigneeIds: [f.member.id],
		});
		expect(fetchMock).not.toHaveBeenCalled();
	});
});
