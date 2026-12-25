import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	checkPushSubscription,
	MAX_PUSH_DEVICES_PER_USER,
	MAX_PUSH_FAILURES,
	notifyIssueAssignment,
	registerPushSubscription,
	removePushSubscription,
} from "../services/push";
import { postAsHuman, seedMember, seedWorkspace } from "./helpers";
import {
	pushCtx,
	seedPushFixture,
	seedPushSubscription,
	stubPushFetch,
	UA_AUTH,
	UA_PUBLIC,
} from "./push-helpers";

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

const subscriptionBody = (endpoint: string, expirationTime: number | null = null) => ({
	endpoint,
	expirationTime,
	keys: { p256dh: UA_PUBLIC, auth: UA_AUTH },
});

async function subscriptionRows(userId: string): Promise<
	Array<{
		endpoint: string;
		workspace_id: string;
		failure_count: number;
		expiration_time: number | null;
	}>
> {
	const { results } = await env.DB.prepare(
		`SELECT endpoint, workspace_id, failure_count, expiration_time
		   FROM push_subscriptions
		  WHERE user_id = ?
		  ORDER BY endpoint`
	)
		.bind(userId)
		.all<{
			endpoint: string;
			workspace_id: string;
			failure_count: number;
			expiration_time: number | null;
		}>();
	return results ?? [];
}

describe("Push device quota and expiry lifecycle (finding 4)", () => {
	it("removes the user's expired devices before applying the eight-device quota", async () => {
		const f = await seedPushFixture();
		for (let i = 0; i < MAX_PUSH_DEVICES_PER_USER - 1; i++) {
			await seedPushSubscription(f.workspace.id, f.member.id);
		}
		const expiredEndpoint = "https://fcm.googleapis.com/fcm/send/expired";
		await seedPushSubscription(f.workspace.id, f.member.id, {
			endpoint: expiredEndpoint,
			expirationTime: Date.now() - 1000,
		});
		const ctx = pushCtx(f, f.member.id, { role: "member" });

		await expect(
			registerPushSubscription(
				ctx,
				subscriptionBody("https://fcm.googleapis.com/fcm/send/new-device")
			)
		).resolves.toEqual({ ok: true });

		const rows = await subscriptionRows(f.member.id);
		expect(rows).toHaveLength(MAX_PUSH_DEVICES_PER_USER);
		expect(rows.some((row) => row.endpoint === expiredEndpoint)).toBe(false);
		expect(
			rows.some((row) => row.endpoint === "https://fcm.googleapis.com/fcm/send/new-device")
		).toBe(true);
	});

	it("allows only one of two concurrent registrations at seven devices", async () => {
		const f = await seedPushFixture();
		for (let i = 0; i < MAX_PUSH_DEVICES_PER_USER - 1; i++) {
			await seedPushSubscription(f.workspace.id, f.member.id);
		}
		const ctx = pushCtx(f, f.member.id, { role: "member" });
		const endpointA = "https://fcm.googleapis.com/fcm/send/concurrent-a";
		const endpointB = "https://fcm.googleapis.com/fcm/send/concurrent-b";

		const results = await Promise.allSettled([
			registerPushSubscription(ctx, subscriptionBody(endpointA)),
			registerPushSubscription(ctx, subscriptionBody(endpointB)),
		]);
		expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
		const rejected = results.filter((r) => r.status === "rejected");
		expect(rejected).toHaveLength(1);
		expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({ kind: "conflict" });

		const rows = await subscriptionRows(f.member.id);
		expect(rows).toHaveLength(MAX_PUSH_DEVICES_PER_USER);
		expect(
			rows.filter((row) => row.endpoint === endpointA || row.endpoint === endpointB)
		).toHaveLength(1);
	});

	it("renews an owned endpoint at the quota and resets its delivery failure state", async () => {
		const f = await seedPushFixture();
		const target = "https://fcm.googleapis.com/fcm/send/renew-me";
		for (let i = 0; i < MAX_PUSH_DEVICES_PER_USER - 1; i++) {
			await seedPushSubscription(f.workspace.id, f.member.id);
		}
		await seedPushSubscription(f.workspace.id, f.member.id, {
			endpoint: target,
			failureCount: MAX_PUSH_FAILURES,
		});
		const ctx = pushCtx(f, f.member.id, { role: "member" });
		const renewal = 1_900_000_000_000;

		await expect(registerPushSubscription(ctx, subscriptionBody(target, renewal))).resolves.toEqual(
			{ ok: true }
		);
		const rows = await subscriptionRows(f.member.id);
		expect(rows).toHaveLength(MAX_PUSH_DEVICES_PER_USER);
		expect(rows.find((row) => row.endpoint === target)).toMatchObject({
			failure_count: 0,
			expiration_time: renewal,
		});
		expect(await checkPushSubscription(ctx, { endpoint: target })).toEqual({
			owned: true,
			deliveryPaused: false,
		});
	});

	it("keeps another user's endpoint a conflict even below the quota", async () => {
		const f = await seedPushFixture();
		const siteB = await seedWorkspace(`site-b-${crypto.randomUUID().slice(0, 8)}`);
		await seedMember(siteB.id, f.member.id, "member");
		const endpoint = "https://fcm.googleapis.com/fcm/send/other-owned";
		await seedPushSubscription(f.workspace.id, f.other.id, { endpoint });
		const ctx = pushCtx(f, f.member.id, { role: "member" });
		const ctxB = pushCtx({ workspace: { id: siteB.id } }, f.member.id, { role: "member" });

		await expect(registerPushSubscription(ctx, subscriptionBody(endpoint))).rejects.toMatchObject({
			kind: "conflict",
			message: expect.stringContaining("another user"),
		});
		await expect(registerPushSubscription(ctxB, subscriptionBody(endpoint))).rejects.toMatchObject({
			kind: "conflict",
			message: expect.stringContaining("another user"),
		});
		const owner = await env.DB.prepare("SELECT user_id FROM push_subscriptions WHERE endpoint = ?")
			.bind(endpoint)
			.first<{ user_id: string }>();
		expect(owner?.user_id).toBe(f.other.id);
	});
});

describe("Per-workspace/site device scoping (finding 2)", () => {
	it("stores the verified workspace, keeps separate site endpoints, and scopes check", async () => {
		const f = await seedPushFixture();
		const siteB = await seedWorkspace(`site-b-${crypto.randomUUID().slice(0, 8)}`);
		await seedMember(siteB.id, f.member.id, "member");
		const ctxA = pushCtx(f, f.member.id, { role: "member" });
		const ctxB = pushCtx({ workspace: { id: siteB.id } }, f.member.id, { role: "member" });
		const endpointA = "https://fcm.googleapis.com/fcm/send/site-a";
		const endpointB = "https://fcm.googleapis.com/fcm/send/site-b";

		await registerPushSubscription(ctxA, subscriptionBody(endpointA));
		await registerPushSubscription(ctxB, subscriptionBody(endpointB));

		const rows = await subscriptionRows(f.member.id);
		expect(rows).toHaveLength(2);
		expect(rows.find((row) => row.endpoint === endpointA)?.workspace_id).toBe(f.workspace.id);
		expect(rows.find((row) => row.endpoint === endpointB)?.workspace_id).toBe(siteB.id);

		expect(await checkPushSubscription(ctxA, { endpoint: endpointA })).toEqual({
			owned: true,
			deliveryPaused: false,
		});
		expect(await checkPushSubscription(ctxB, { endpoint: endpointA })).toEqual({
			owned: false,
			deliveryPaused: false,
		});
		expect(await checkPushSubscription(ctxB, { endpoint: endpointB })).toEqual({
			owned: true,
			deliveryPaused: false,
		});
		expect(await checkPushSubscription(ctxA, { endpoint: endpointB })).toEqual({
			owned: false,
			deliveryPaused: false,
		});
	});

	it("rebinds a same-user endpoint to the workspace that re-registers it and resets paused state", async () => {
		const f = await seedPushFixture();
		const siteB = await seedWorkspace(`site-b-${crypto.randomUUID().slice(0, 8)}`);
		await seedMember(siteB.id, f.member.id, "member");
		const ctxA = pushCtx(f, f.member.id, { role: "member" });
		const ctxB = pushCtx({ workspace: { id: siteB.id } }, f.member.id, { role: "member" });
		const endpoint = "https://fcm.googleapis.com/fcm/send/rebind";

		await registerPushSubscription(ctxA, subscriptionBody(endpoint));
		await env.DB.prepare("UPDATE push_subscriptions SET failure_count = ? WHERE endpoint = ?")
			.bind(MAX_PUSH_FAILURES, endpoint)
			.run();
		expect(await checkPushSubscription(ctxA, { endpoint })).toEqual({
			owned: true,
			deliveryPaused: true,
		});

		const renewal = 1_900_000_000_000;
		await registerPushSubscription(ctxB, subscriptionBody(endpoint, renewal));
		const rows = await env.DB.prepare(
			`SELECT workspace_id, failure_count, expiration_time
			   FROM push_subscriptions WHERE endpoint = ?`
		)
			.bind(endpoint)
			.all<{ workspace_id: string; failure_count: number; expiration_time: number | null }>();
		expect(rows.results).toHaveLength(1);
		expect(rows.results[0]).toEqual({
			workspace_id: siteB.id,
			failure_count: 0,
			expiration_time: renewal,
		});
		expect(await checkPushSubscription(ctxA, { endpoint })).toEqual({
			owned: false,
			deliveryPaused: false,
		});
		expect(await checkPushSubscription(ctxB, { endpoint })).toEqual({
			owned: true,
			deliveryPaused: false,
		});
	});

	it("removes only the current workspace's device", async () => {
		const f = await seedPushFixture();
		const siteB = await seedWorkspace(`site-b-${crypto.randomUUID().slice(0, 8)}`);
		await seedMember(siteB.id, f.member.id, "member");
		const ctxA = pushCtx(f, f.member.id, { role: "member" });
		const ctxB = pushCtx({ workspace: { id: siteB.id } }, f.member.id, { role: "member" });
		const endpointA = "https://fcm.googleapis.com/fcm/send/remove-a";
		const endpointB = "https://fcm.googleapis.com/fcm/send/remove-b";
		await registerPushSubscription(ctxA, subscriptionBody(endpointA));
		await registerPushSubscription(ctxB, subscriptionBody(endpointB));

		// A request from site A cannot remove site B's registration.
		await expect(removePushSubscription(ctxA, { endpoint: endpointB })).resolves.toEqual({
			ok: true,
		});
		expect(await checkPushSubscription(ctxB, { endpoint: endpointB })).toEqual({
			owned: true,
			deliveryPaused: false,
		});

		await expect(removePushSubscription(ctxA, { endpoint: endpointA })).resolves.toEqual({
			ok: true,
		});
		expect(await checkPushSubscription(ctxA, { endpoint: endpointA })).toEqual({
			owned: false,
			deliveryPaused: false,
		});
		expect(await checkPushSubscription(ctxB, { endpoint: endpointB })).toEqual({
			owned: true,
			deliveryPaused: false,
		});
	});

	it("counts site registrations across sites toward the eight-device cap", async () => {
		const f = await seedPushFixture();
		const siteB = await seedWorkspace(`site-b-${crypto.randomUUID().slice(0, 8)}`);
		await seedMember(siteB.id, f.member.id, "member");
		for (let i = 0; i < MAX_PUSH_DEVICES_PER_USER - 1; i++) {
			await seedPushSubscription(f.workspace.id, f.member.id);
		}
		const ctxB = pushCtx({ workspace: { id: siteB.id } }, f.member.id, { role: "member" });
		const eighth = "https://fcm.googleapis.com/fcm/send/site-b-eighth";
		const ninth = "https://fcm.googleapis.com/fcm/send/site-b-ninth";

		await expect(registerPushSubscription(ctxB, subscriptionBody(eighth))).resolves.toEqual({
			ok: true,
		});
		await expect(registerPushSubscription(ctxB, subscriptionBody(ninth))).rejects.toMatchObject({
			kind: "conflict",
		});
		const rows = await subscriptionRows(f.member.id);
		expect(rows).toHaveLength(MAX_PUSH_DEVICES_PER_USER);
		expect(rows.find((row) => row.endpoint === eighth)?.workspace_id).toBe(siteB.id);
		expect(rows.some((row) => row.endpoint === ninth)).toBe(false);
	});
});

describe("Push delivery-paused check contract (finding 5)", () => {
	it("exposes deliveryPaused through the HTTP check response without device secrets", async () => {
		const f = await seedPushFixture();
		const device = await seedPushSubscription(f.workspace.id, f.member.id, {
			failureCount: MAX_PUSH_FAILURES,
		});
		const res = await postAsHuman("/api/push/subscriptions/check", f.member.email, f.slug, {
			endpoint: device.endpoint,
		});
		expect(res.status).toBe(200);
		const body = (await res.json()) as Record<string, unknown>;
		expect(body).toEqual({ owned: true, deliveryPaused: true });
		expect(Object.keys(body).sort()).toEqual(["deliveryPaused", "owned"]);
	});

	it("reports owned plus deliveryPaused for the signed-in device without endpoint or keys", async () => {
		const f = await seedPushFixture();
		const ctx = pushCtx(f, f.member.id, { role: "member" });
		expect(
			await checkPushSubscription(ctx, {
				endpoint: "https://fcm.googleapis.com/fcm/send/unowned",
			})
		).toEqual({ owned: false, deliveryPaused: false });

		const healthy = await seedPushSubscription(f.workspace.id, f.member.id, {
			failureCount: MAX_PUSH_FAILURES - 1,
		});
		const healthyCheck = await checkPushSubscription(ctx, { endpoint: healthy.endpoint });
		expect(healthyCheck).toEqual({ owned: true, deliveryPaused: false });
		expect(Object.keys(healthyCheck).sort()).toEqual(["deliveryPaused", "owned"]);

		const paused = await seedPushSubscription(f.workspace.id, f.member.id, {
			failureCount: MAX_PUSH_FAILURES,
		});
		expect(await checkPushSubscription(ctx, { endpoint: paused.endpoint })).toEqual({
			owned: true,
			deliveryPaused: true,
		});
	});

	it("pauses after five failures, skips delivery, and recovers after re-registering the same endpoint", async () => {
		const f = await seedPushFixture();
		const endpoint = "https://fcm.googleapis.com/fcm/send/paused-recovery";
		const device = await seedPushSubscription(f.workspace.id, f.member.id, { endpoint });
		const memberCtx = pushCtx(f, f.member.id, { role: "member" });
		const ownerCtx = pushCtx(f, f.owner.id, { role: "owner" });

		const failingFetch = stubPushFetch(500);
		for (let i = 0; i < MAX_PUSH_FAILURES; i++) {
			await notifyIssueAssignment(ownerCtx, {
				projectId: f.project.id,
				issueId: crypto.randomUUID(),
				assigneeIds: [f.member.id],
			});
		}
		expect(failingFetch).toHaveBeenCalledTimes(MAX_PUSH_FAILURES);
		expect(await checkPushSubscription(memberCtx, { endpoint })).toEqual({
			owned: true,
			deliveryPaused: true,
		});

		// At the cap the sender skips the device entirely, so even a healthy provider
		// response never arrives until the client re-registers the endpoint.
		const pausedFetch = stubPushFetch(201);
		await notifyIssueAssignment(ownerCtx, {
			projectId: f.project.id,
			issueId: crypto.randomUUID(),
			assigneeIds: [f.member.id],
		});
		expect(pausedFetch).not.toHaveBeenCalled();

		await expect(registerPushSubscription(memberCtx, subscriptionBody(endpoint))).resolves.toEqual({
			ok: true,
		});
		expect(await checkPushSubscription(memberCtx, { endpoint })).toEqual({
			owned: true,
			deliveryPaused: false,
		});

		const resumedFetch = stubPushFetch(201);
		await notifyIssueAssignment(ownerCtx, {
			projectId: f.project.id,
			issueId: crypto.randomUUID(),
			assigneeIds: [f.member.id],
		});
		expect(resumedFetch).toHaveBeenCalledTimes(1);
		expect(resumedFetch.mock.calls[0]![0]).toBe(device.endpoint);
		const row = await env.DB.prepare("SELECT failure_count FROM push_subscriptions WHERE id = ?")
			.bind(device.id)
			.first<{ failure_count: number }>();
		expect(row?.failure_count).toBe(0);
	});
});
