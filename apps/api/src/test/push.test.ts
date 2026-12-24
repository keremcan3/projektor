import { env, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deleteProject } from "../services/projects";
import {
	checkPushSubscription,
	MAX_PUSH_DEVICES_PER_USER,
	registerPushSubscription,
	removePushSubscription,
} from "../services/push";
import type { ServiceCtx } from "../services/types";
import { deleteWorkspace, removeMember } from "../services/workspaces";
import {
	authHeaders,
	seedGroupGrant,
	seedMember,
	seedProject,
	seedToken,
	seedUser,
	seedWorkspace,
} from "./helpers";
import {
	pushCtx,
	seedProjectMember,
	seedPushFixture,
	seedPushPreference,
	seedPushSubscription,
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
				user_id: string;
				p256dh: string;
				auth: string;
				expiration_time: number | null;
			}>();
		expect(rows.results).toHaveLength(1);
		expect(rows.results[0]).toMatchObject({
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
		expect(await json(owned)).toEqual({ owned: true });
		const notOwned = await humanFetch("/api/push/subscriptions/check", f.other.email, f.slug, {
			method: "POST",
			body: JSON.stringify({ endpoint }),
		});
		const notOwnedBody = await json(notOwned);
		expect(notOwnedBody).toEqual({ owned: false });
		expect(Object.keys(notOwnedBody)).toEqual(["owned"]);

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
		expect(await json(checkAfterRemove)).toEqual({ owned: false });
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
				await seedPushSubscription(f.member.id, {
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
	it("removes a removed member's project preferences, keeping user-owned devices", async () => {
		const f = await seedPushFixture();
		const target = await seedProjectMember(f.workspace.id, f.project.id, "member");
		const device = await seedPushSubscription(target.id);
		await seedPushPreference(f.workspace.id, target.id, f.project.id, false);

		const otherWorkspace = await seedWorkspace(`other-${crypto.randomUUID().slice(0, 8)}`);
		const otherProject = await seedProject(otherWorkspace.id, "OTHER");
		await seedMember(otherWorkspace.id, target.id, "member");
		await seedGroupGrant(otherWorkspace.id, target.id, otherProject.id, "member");
		await seedPushPreference(otherWorkspace.id, target.id, otherProject.id, false);

		await removeMember(pushCtx(f, f.owner.id, { role: "owner" }), target.id);

		expect(await subscriptionRow(device.id)).not.toBeNull();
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

	it("removes project preferences when a project is deleted, leaving devices intact", async () => {
		const f = await seedPushFixture();
		const extra = await seedProject(f.workspace.id, "EXTRA");
		await seedPushPreference(f.workspace.id, f.member.id, extra.id, false);
		const device = await seedPushSubscription(f.member.id);

		await deleteProject(pushCtx(f, f.owner.id, { role: "owner" }), extra.id);

		const prefs = await env.DB.prepare(
			"SELECT COUNT(*) AS n FROM push_project_preferences WHERE workspace_id = ? AND project_id = ?"
		)
			.bind(f.workspace.id, extra.id)
			.first<{ n: number }>();
		expect(prefs?.n).toBe(0);
		expect(await subscriptionRow(device.id)).not.toBeNull();
	});

	it("removes workspace preferences when a workspace is deleted, keeping user-owned devices", async () => {
		const workspace = await seedWorkspace(`del-${crypto.randomUUID().slice(0, 8)}`);
		const owner = await seedUser(`del-owner-${crypto.randomUUID().slice(0, 8)}@example.com`);
		await seedMember(workspace.id, owner.id, "owner");
		const subscription = await seedPushSubscription(owner.id);
		// deleteWorkspace refuses while the workspace has projects, so the preference row
		// points at a project in another workspace — the workspace sweep must still remove
		// it by workspace_id.
		const otherWorkspace = await seedWorkspace(`other-${crypto.randomUUID().slice(0, 8)}`);
		const otherProject = await seedProject(otherWorkspace.id, "OTHER");
		await seedPushPreference(workspace.id, owner.id, otherProject.id, false);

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

		expect(await subscriptionRow(subscription.id)).not.toBeNull();
		const prefs = await env.DB.prepare(
			"SELECT COUNT(*) AS n FROM push_project_preferences WHERE workspace_id = ?"
		)
			.bind(workspace.id)
			.first<{ n: number }>();
		expect(prefs?.n).toBe(0);
	});
});
