import { env } from "cloudflare:test";
import { vi } from "vitest";
import { registerRateLimiter } from "../lib/rate-limit-context";
import { decodeBase64Url, encodeBase64Url, registerWebPushEnv } from "../lib/web-push";
import { bumpRateCounter } from "../middleware/rate-limit";
import type { ServiceCtx } from "../services/types";
import { seedGroupGrant, seedMember, seedProject, seedUser, seedWorkspace } from "./helpers";

// Fixed RFC 8291 key material: the sender key pair doubles as the VAPID pair and the
// receiver keys are a valid browser subscription. Using them across tests keeps the
// encrypted payload decryptable without generating keys per row.
export const VAPID_PUBLIC =
	"BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8";
export const VAPID_PRIVATE = "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw";
export const VAPID_SUBJECT = "mailto:push@example.com";
export const VAPID_RAW = {
	publicKey: VAPID_PUBLIC,
	privateKey: VAPID_PRIVATE,
	subject: VAPID_SUBJECT,
};
export const UA_PUBLIC =
	"BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4";
export const UA_AUTH = "BTBZMqHH6r4Tts7J_aSIgg";
export const UA_PRIVATE = "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94";

export type PushFixture = Awaited<ReturnType<typeof seedPushFixture>>;

export async function seedPushFixture() {
	const workspace = await seedWorkspace(`push-${crypto.randomUUID().slice(0, 8)}`);
	const project = await seedProject(workspace.id, "PUSH");
	const owner = await seedUser(`owner-${crypto.randomUUID().slice(0, 8)}@example.com`);
	await seedMember(workspace.id, owner.id, "owner");
	const member = await seedUser(`member-${crypto.randomUUID().slice(0, 8)}@example.com`);
	await seedMember(workspace.id, member.id, "member");
	await seedGroupGrant(workspace.id, member.id, project.id, "member");
	const other = await seedUser(`other-${crypto.randomUUID().slice(0, 8)}@example.com`);
	await seedMember(workspace.id, other.id, "member");
	return { workspace, project, owner, member, other, slug: workspace.slug };
}

export async function seedProjectMember(
	workspaceId: string,
	projectId: string,
	role = "member"
): Promise<{ id: string; email: string }> {
	const user = await seedUser(`recipient-${crypto.randomUUID().slice(0, 8)}@example.com`);
	await seedMember(workspaceId, user.id, "member");
	await seedGroupGrant(workspaceId, user.id, projectId, role);
	return user;
}

export async function seedPushSubscription(
	workspaceId: string,
	userId: string,
	opts?: Readonly<{
		endpoint?: string;
		expirationTime?: number | null;
		failureCount?: number;
		createdAt?: number;
	}>
): Promise<{ id: string; endpoint: string }> {
	const id = crypto.randomUUID();
	const endpoint = opts?.endpoint ?? `https://fcm.googleapis.com/fcm/send/${crypto.randomUUID()}`;
	const now = opts?.createdAt ?? Math.floor(Date.now() / 1000);
	await env.DB.prepare(
		`INSERT INTO push_subscriptions
		   (id, workspace_id, user_id, endpoint, p256dh, auth, expiration_time, created_at,
		    updated_at, failure_count)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
	)
		.bind(
			id,
			workspaceId,
			userId,
			endpoint,
			UA_PUBLIC,
			UA_AUTH,
			opts?.expirationTime ?? null,
			now,
			now,
			opts?.failureCount ?? 0
		)
		.run();
	return { id, endpoint };
}

export async function seedPushPreference(
	workspaceId: string,
	userId: string,
	projectId: string,
	enabled: boolean
): Promise<void> {
	await env.DB.prepare(
		`INSERT INTO push_project_preferences (workspace_id, user_id, project_id, enabled, updated_at)
		 VALUES (?, ?, ?, ?, ?)
		 ON CONFLICT(workspace_id, user_id, project_id) DO UPDATE SET
		   enabled = excluded.enabled, updated_at = excluded.updated_at`
	)
		.bind(workspaceId, userId, projectId, enabled ? 1 : 0, Math.floor(Date.now() / 1000))
		.run();
}

export async function subscriptionRow(id: string): Promise<{
	id: string;
	user_id: string;
	endpoint: string;
	expiration_time: number | null;
	updated_at: number;
	last_success_at: number | null;
	last_failure_at: number | null;
	last_status_code: number | null;
	failure_count: number;
} | null> {
	return env.DB.prepare("SELECT * FROM push_subscriptions WHERE id = ?").bind(id).first<{
		id: string;
		user_id: string;
		endpoint: string;
		expiration_time: number | null;
		updated_at: number;
		last_success_at: number | null;
		last_failure_at: number | null;
		last_status_code: number | null;
		failure_count: number;
	}>();
}

export function pushCtx(
	fixture: Readonly<{ workspace: { id: string } }>,
	userId: string,
	opts?: Readonly<{
		role?: "owner" | "admin" | "member" | "viewer";
		webPush?: boolean;
		coalesce?: boolean | "error";
		hub?: DurableObjectNamespace;
		authKind?: "human" | "agent";
	}>
): ServiceCtx {
	const authKind = opts?.authKind ?? "human";
	const ctx = {
		db: env.DB,
		kv: env.KV,
		r2: env.R2,
		workspaceId: fixture.workspace.id,
		userId,
		role: opts?.role,
		authKind,
		auth: authKind === "agent" ? { kind: "agent", method: "pk" } : { kind: "human", method: "dev" },
		...(opts?.hub ? { workspaceHub: opts.hub } : {}),
	} as ServiceCtx;
	if (opts?.webPush !== false) registerWebPushEnv(ctx, VAPID_RAW);
	if (opts?.coalesce === "error") {
		registerRateLimiter(ctx, async () => {
			throw new Error("limiter unavailable");
		});
	} else if (opts?.coalesce !== false) {
		registerRateLimiter(ctx, (key, windowSecs) => bumpRateCounter(env, key, windowSecs));
	}
	return ctx;
}

export function stubPushFetch(status = 201): ReturnType<typeof vi.fn> {
	const fetchMock = vi.fn(async () => new Response(null, { status }));
	vi.stubGlobal("fetch", fetchMock);
	return fetchMock;
}

export function hubWithPresence(reading: boolean | "error"): {
	namespace: DurableObjectNamespace;
	fetchMock: ReturnType<typeof vi.fn>;
} {
	const fetchMock = vi.fn(async (input: string | URL | Request, _init?: RequestInit) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		if (url.endsWith("/presence")) {
			if (reading === "error") throw new Error("hub unavailable");
			return new Response(JSON.stringify({ reading }), {
				headers: { "Content-Type": "application/json" },
			});
		}
		return new Response(JSON.stringify({ recipientCount: 0 }), {
			headers: { "Content-Type": "application/json" },
		});
	});
	const namespace = {
		idFromName: vi.fn(() => "hub-id"),
		get: vi.fn(() => ({ fetch: fetchMock })),
	} as unknown as DurableObjectNamespace;
	return { namespace, fetchMock };
}

async function hmacSha256(key: Uint8Array, message: Uint8Array): Promise<Uint8Array> {
	const cryptoKey = await crypto.subtle.importKey(
		"raw",
		key,
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"]
	);
	return new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, message));
}

function concat(...parts: Uint8Array[]): Uint8Array {
	const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
	let offset = 0;
	for (const part of parts) {
		out.set(part, offset);
		offset += part.length;
	}
	return out;
}

const UTF8 = new TextEncoder();

/** Decrypts an aes128gcm body sent to the fixed UA subscription keys (test-only mirror). */
export async function decryptPushBody(body: Uint8Array): Promise<unknown> {
	const salt = body.slice(0, 16);
	const idLen = body[20];
	const senderPublic = body.slice(21, 21 + idLen);
	const ciphertext = body.slice(21 + idLen);
	const uaPublic = decodeBase64Url(UA_PUBLIC)!;
	const uaPrivate = decodeBase64Url(UA_PRIVATE)!;
	const privateKey = await crypto.subtle.importKey(
		"jwk",
		{
			kty: "EC",
			crv: "P-256",
			x: encodeBase64Url(uaPublic.slice(1, 33)),
			y: encodeBase64Url(uaPublic.slice(33, 65)),
			d: encodeBase64Url(uaPrivate),
		},
		{ name: "ECDH", namedCurve: "P-256" },
		false,
		["deriveBits"]
	);
	const senderKey = await crypto.subtle.importKey(
		"raw",
		senderPublic,
		{ name: "ECDH", namedCurve: "P-256" },
		false,
		[]
	);
	const shared = new Uint8Array(
		await crypto.subtle.deriveBits(
			{ name: "ECDH", public: senderKey } as unknown as SubtleCryptoDeriveKeyAlgorithm,
			privateKey,
			256
		)
	);
	const authSecret = decodeBase64Url(UA_AUTH)!;
	const prkKey = await hmacSha256(authSecret, shared);
	const keyInfo = concat(UTF8.encode("WebPush: info"), new Uint8Array([0]), uaPublic, senderPublic);
	const ikm = await hmacSha256(prkKey, concat(keyInfo, new Uint8Array([1])));
	const prk = await hmacSha256(salt, ikm);
	const cek = (
		await hmacSha256(
			prk,
			concat(UTF8.encode("Content-Encoding: aes128gcm"), new Uint8Array([0, 1]))
		)
	).slice(0, 16);
	const nonce = (
		await hmacSha256(prk, concat(UTF8.encode("Content-Encoding: nonce"), new Uint8Array([0, 1])))
	).slice(0, 12);
	const aesKey = await crypto.subtle.importKey("raw", cek, { name: "AES-GCM" }, false, ["decrypt"]);
	const plaintext = new Uint8Array(
		await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce }, aesKey, ciphertext)
	);
	return JSON.parse(new TextDecoder().decode(plaintext.slice(0, -1)));
}
