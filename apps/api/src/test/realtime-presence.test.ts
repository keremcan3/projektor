import { env, SELF } from "cloudflare:test";
import type { Env } from "@projektor/types";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkspaceHub } from "../realtime/workspace-hub";
import {
	authHeaders,
	seedMember,
	seedProjectFixture,
	seedUser,
	seedUserToken,
	seedWorkspace,
} from "./helpers";
import { resetRateLimits } from "./rate-limit-reset";

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

function mockHubSocket(initial: Record<string, unknown>) {
	let attachment = initial;
	const socket = {
		send: vi.fn(),
		close: vi.fn(),
		serializeAttachment: vi.fn((next: Record<string, unknown>) => {
			attachment = next;
		}),
		deserializeAttachment: vi.fn(() => attachment),
	};
	return {
		socket,
		get attachment() {
			return attachment;
		},
		set attachment(next: Record<string, unknown>) {
			attachment = next;
		},
	};
}

function hubFor(
	sockets: Array<{
		deserializeAttachment?: unknown;
		send?: unknown;
		close?: unknown;
		serializeAttachment?: unknown;
	}>
): WorkspaceHub {
	const state = {
		acceptWebSocket: vi.fn(),
		getWebSockets: vi.fn().mockReturnValue(sockets),
	};
	return new WorkspaceHub(state as unknown as DurableObjectState, env as unknown as Env);
}

describe("WorkspaceHub focus presence (RFC #613)", () => {
	it("stores focus/unfocus in the socket attachment and answers internal POST /presence", async () => {
		const { workspaceId, userId, projectId } = await seedProjectFixture({ role: "owner" });
		const issueId = crypto.randomUUID();
		const now = Math.floor(Date.now() / 1000);
		const held = mockHubSocket({
			userId,
			workspaceId,
			role: "owner",
			visibleProjectIds: [projectId],
			subscribedAt: now,
			snapshotAt: now,
			credential: null,
		});
		const hub = hubFor([held.socket]);

		const presence = async (body: unknown) => {
			const res = await hub.fetch(
				new Request("http://localhost/presence", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify(body),
				})
			);
			return { status: res.status, body: (await res.json()) as { reading?: boolean } };
		};

		expect((await presence({ userId, issueId })).body).toEqual({ reading: false });

		await hub.webSocketMessage(
			held.socket as unknown as WebSocket,
			JSON.stringify({ action: "focus", issueId })
		);
		expect(held.attachment.focusIssueId).toBe(issueId);
		expect(held.attachment.focusAt).toBeTypeOf("number");
		expect((await presence({ userId, issueId })).body).toEqual({ reading: true });
		expect((await presence({ userId, issueId: crypto.randomUUID() })).body).toEqual({
			reading: false,
		});
		expect((await presence({ userId: crypto.randomUUID(), issueId })).body).toEqual({
			reading: false,
		});

		await hub.webSocketMessage(
			held.socket as unknown as WebSocket,
			JSON.stringify({ action: "unfocus" })
		);
		expect(held.attachment.focusIssueId).toBeNull();
		expect((await presence({ userId, issueId })).body).toEqual({ reading: false });
	});

	it("ignores malformed focus ids and rejects malformed presence bodies", async () => {
		const { workspaceId, userId, projectId } = await seedProjectFixture({ role: "owner" });
		const now = Math.floor(Date.now() / 1000);
		const held = mockHubSocket({
			userId,
			workspaceId,
			role: "owner",
			visibleProjectIds: [projectId],
			subscribedAt: now,
			snapshotAt: now,
			credential: null,
		});
		const hub = hubFor([held.socket]);
		await hub.webSocketMessage(
			held.socket as unknown as WebSocket,
			JSON.stringify({ action: "focus", issueId: "../../admin" })
		);
		expect(held.attachment.focusIssueId).toBeUndefined();

		const bad = await hub.fetch(
			new Request("http://localhost/presence", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ userId }),
			})
		);
		expect(bad.status).toBe(400);
	});

	it("expires focus after the TTL and clears it when the socket closes", async () => {
		const { workspaceId, userId, projectId } = await seedProjectFixture({ role: "owner" });
		const issueId = crypto.randomUUID();
		const now = Math.floor(Date.now() / 1000);
		const held = mockHubSocket({
			userId,
			workspaceId,
			role: "owner",
			visibleProjectIds: [projectId],
			subscribedAt: now,
			snapshotAt: now,
			credential: null,
			focusIssueId: issueId,
			focusAt: now - 601,
		});
		const hub = hubFor([held.socket]);
		const stale = await hub.fetch(
			new Request("http://localhost/presence", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ userId, issueId }),
			})
		);
		expect(await stale.json()).toEqual({ reading: false });

		held.attachment = { ...held.attachment, focusAt: now - 5 };
		const fresh = await hub.fetch(
			new Request("http://localhost/presence", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ userId, issueId }),
			})
		);
		expect(await fresh.json()).toEqual({ reading: true });

		await hub.webSocketClose(held.socket as unknown as WebSocket, 1000, "bye", true);
		expect(held.attachment.focusIssueId).toBeNull();
		expect(held.attachment.focusAt).toBeNull();
		expect(held.socket.close).toHaveBeenCalledWith(1000, "Closed");
	});

	it("caps sockets per user", async () => {
		const f = await seedProjectFixture({ role: "member" });
		const existing = Array.from({ length: 20 }, () => ({
			deserializeAttachment: () => ({
				userId: f.userId,
				workspaceId: f.workspaceId,
				role: "member",
				visibleProjectIds: [f.projectId],
			}),
		}));
		const acceptWebSocket = vi.fn();
		const hub = new WorkspaceHub(
			{
				acceptWebSocket,
				getWebSockets: vi.fn().mockReturnValue(existing),
			} as unknown as DurableObjectState,
			env as unknown as Env
		);
		const res = await hub.fetch(
			new Request("http://localhost/realtime", {
				headers: {
					Upgrade: "websocket",
					"X-Internal-User-Id": f.userId,
					"X-Internal-Workspace-Id": f.workspaceId,
				},
			})
		);
		expect(res.status).toBe(429);
		expect(acceptWebSocket).not.toHaveBeenCalled();
	});

	it("is not reachable through the public realtime route", async () => {
		const f = await seedProjectFixture({ role: "owner" });
		await resetRateLimits();
		const res = await SELF.fetch("http://localhost/api/realtime", {
			method: "POST",
			headers: authHeaders(f.token, f.slug),
			body: JSON.stringify({ userId: f.userId, issueId: crypto.randomUUID() }),
		});
		expect(res.status).toBe(404);
	});
});

describe("Browser realtime workspace query fallback", () => {
	it("resolves ?workspace=<slug> for a member's WebSocket upgrade (reaches the hub check)", async () => {
		const f = await seedProjectFixture({ role: "member" });
		await resetRateLimits();
		const res = await SELF.fetch(
			`http://localhost/api/realtime?workspace=${encodeURIComponent(f.slug)}`,
			{
				headers: { Authorization: `Bearer ${f.token}`, Upgrade: "websocket" },
			}
		);
		// WORKSPACE_HUB is absent in the test config: 501 proves auth + workspace
		// resolution passed (not the 400 "missing X-Workspace-Slug" response).
		expect(res.status).toBe(501);
	});

	it("still rejects a missing workspace, an unknown workspace and a non-member", async () => {
		const f = await seedProjectFixture({ role: "member" });
		await resetRateLimits();
		const missing = await SELF.fetch("http://localhost/api/realtime", {
			headers: { Authorization: `Bearer ${f.token}`, Upgrade: "websocket" },
		});
		expect(missing.status).toBe(400);

		const unknown = await SELF.fetch("http://localhost/api/realtime?workspace=nope-nope", {
			headers: { Authorization: `Bearer ${f.token}`, Upgrade: "websocket" },
		});
		expect(unknown.status).toBe(404);

		const other = await seedWorkspace(`other-${crypto.randomUUID().slice(0, 8)}`);
		const otherUser = await seedUser(`outsider-${crypto.randomUUID().slice(0, 8)}@example.com`);
		await seedMember(other.id, otherUser.id, "member");
		const userToken = await seedUserToken(f.userId);
		await resetRateLimits();
		const nonMember = await SELF.fetch(
			`http://localhost/api/realtime?workspace=${encodeURIComponent(other.slug)}`,
			{
				headers: { Authorization: `Bearer ${userToken}`, Upgrade: "websocket" },
			}
		);
		expect(nonMember.status).toBe(403);
	});

	it("does not broaden the query fallback to other API paths", async () => {
		const f = await seedProjectFixture({ role: "member" });
		await resetRateLimits();
		const res = await SELF.fetch(
			`http://localhost/api/issues?workspace=${encodeURIComponent(f.slug)}`,
			{ headers: { Authorization: `Bearer ${f.token}` } }
		);
		expect(res.status).toBe(400);
	});
});

describe("Browser realtime Origin validation", () => {
	const queryPath = (slug: string) => `/api/realtime?workspace=${encodeURIComponent(slug)}`;

	it("allows a same-origin upgrade on both realtime routes", async () => {
		const f = await seedProjectFixture({ role: "member" });
		await resetRateLimits();
		const queryRes = await SELF.fetch(`http://localhost${queryPath(f.slug)}`, {
			headers: {
				Authorization: `Bearer ${f.token}`,
				Upgrade: "websocket",
				Origin: "http://localhost",
			},
		});
		expect(queryRes.status).toBe(501);

		await resetRateLimits();
		const slugRes = await SELF.fetch(`http://localhost/api/workspaces/${f.slug}/realtime`, {
			headers: {
				...authHeaders(f.token, f.slug),
				Upgrade: "websocket",
				Origin: "http://localhost",
			},
		});
		expect(slugRes.status).toBe(501);
	});

	it("rejects a cross-origin upgrade before the hub on both routes", async () => {
		const f = await seedProjectFixture({ role: "member" });
		for (const origin of ["https://attacker.example", "null"]) {
			await resetRateLimits();
			const queryRes = await SELF.fetch(`http://localhost${queryPath(f.slug)}`, {
				headers: {
					Authorization: `Bearer ${f.token}`,
					Upgrade: "websocket",
					Origin: origin,
				},
			});
			expect(queryRes.status, origin).toBe(403);
			expect(((await queryRes.json()) as { error: string }).error).toContain("Cross-origin");

			await resetRateLimits();
			const slugRes = await SELF.fetch(`http://localhost/api/workspaces/${f.slug}/realtime`, {
				headers: {
					...authHeaders(f.token, f.slug),
					Upgrade: "websocket",
					Origin: origin,
				},
			});
			expect(slugRes.status, origin).toBe(403);
			expect(((await slugRes.json()) as { error: string }).error).toContain("Cross-origin");
		}
	});

	it("allows an origin explicitly listed in CORS_ALLOWED_ORIGINS", async () => {
		const f = await seedProjectFixture({ role: "member" });
		const previous = env.CORS_ALLOWED_ORIGINS;
		env.CORS_ALLOWED_ORIGINS = "https://app.example, https://other.example";
		try {
			await resetRateLimits();
			const queryRes = await SELF.fetch(`http://localhost${queryPath(f.slug)}`, {
				headers: {
					Authorization: `Bearer ${f.token}`,
					Upgrade: "websocket",
					Origin: "https://app.example",
				},
			});
			expect(queryRes.status).toBe(501);

			await resetRateLimits();
			const slugRes = await SELF.fetch(`http://localhost/api/workspaces/${f.slug}/realtime`, {
				headers: {
					...authHeaders(f.token, f.slug),
					Upgrade: "websocket",
					Origin: "https://other.example",
				},
			});
			expect(slugRes.status).toBe(501);
		} finally {
			env.CORS_ALLOWED_ORIGINS = previous;
		}
	});

	it("allows an absent Origin for non-browser clients", async () => {
		const f = await seedProjectFixture({ role: "member" });
		await resetRateLimits();
		const queryRes = await SELF.fetch(`http://localhost${queryPath(f.slug)}`, {
			headers: { Authorization: `Bearer ${f.token}`, Upgrade: "websocket" },
		});
		expect(queryRes.status).toBe(501);

		await resetRateLimits();
		const slugRes = await SELF.fetch(`http://localhost/api/workspaces/${f.slug}/realtime`, {
			headers: { ...authHeaders(f.token, f.slug), Upgrade: "websocket" },
		});
		expect(slugRes.status).toBe(501);
	});
});
