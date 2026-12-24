import { describe, expect, it, vi } from "vitest";
import {
	buildVapidAuthorization,
	decodeBase64Url,
	deliverWebPush,
	encodeBase64Url,
	encryptWebPushPayload,
	normalizePushEndpoint,
	resolveWebPushConfig,
	VAPID_JWT_LIFETIME_SECONDS,
	validateSubscriptionKeys,
} from "../lib/web-push";
import { featureConfig } from "../routes/config";

// RFC 8291 Appendix A fixed test vector (Web Push message encryption) and the RFC 8292
// example JWT claims. The RFC 8291 sender key pair doubles as a fixed VAPID key pair.
const RFC8291 = {
	authSecret: "BTBZMqHH6r4Tts7J_aSIgg",
	uaPublic:
		"BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
	senderPrivate: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
	senderPublic:
		"BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
	salt: "DGv6ra1nlYgDCS1FRnbzlw",
	plaintext: "When I grow up, I want to be a watermelon",
	body: "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
};

const VAPID = {
	publicKey: RFC8291.senderPublic,
	privateKey: RFC8291.senderPrivate,
	subject: "mailto:push@example.com",
};

const RFC8292_ENDPOINT = "https://push.example.net/p/abc";
const RFC8292_HEADER = "eyJ0eXAiOiJKV1QiLCJhbGciOiJFUzI1NiJ9";
const RFC8292_CLAIMS =
	"eyJhdWQiOiJodHRwczovL3B1c2guZXhhbXBsZS5uZXQiLCJleHAiOjE0NTM1MjM3NjgsInN1YiI6Im1haWx0bzpwdXNoQGV4YW1wbGUuY29tIn0";

async function generateSubscriptionKeys(): Promise<{
	p256dh: string;
	auth: string;
	fetchPublic: Uint8Array;
}> {
	const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
		"deriveBits",
	])) as CryptoKeyPair;
	const publicBytes = new Uint8Array(
		(await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer
	);
	return {
		p256dh: encodeBase64Url(publicBytes),
		auth: encodeBase64Url(crypto.getRandomValues(new Uint8Array(16))),
		fetchPublic: publicBytes,
	};
}

describe("RFC 8291 Web Push encryption", () => {
	it("matches the Appendix A fixed test vector byte for byte", async () => {
		const body = await encryptWebPushPayload({
			plaintext: new TextEncoder().encode(RFC8291.plaintext),
			uaPublicKey: decodeBase64Url(RFC8291.uaPublic)!,
			authSecret: decodeBase64Url(RFC8291.authSecret)!,
			senderPrivateKey: decodeBase64Url(RFC8291.senderPrivate)!,
			senderPublicKey: decodeBase64Url(RFC8291.senderPublic)!,
			salt: decodeBase64Url(RFC8291.salt)!,
		});
		expect(encodeBase64Url(body)).toBe(RFC8291.body);
		expect(body.length).toBe(144);
	});

	it("generates fresh ephemeral keys and a random salt when not given a vector", async () => {
		const keys = await generateSubscriptionKeys();
		const input = {
			plaintext: new TextEncoder().encode("hello"),
			uaPublicKey: decodeBase64Url(keys.p256dh)!,
			authSecret: decodeBase64Url(keys.auth)!,
		};
		const first = await encryptWebPushPayload(input);
		const second = await encryptWebPushPayload(input);
		expect(first.length).toBeGreaterThan(86);
		expect(encodeBase64Url(first)).not.toBe(encodeBase64Url(second));
	});
});

describe("VAPID (RFC 8292)", () => {
	it("produces the RFC 8292 header and claims and signs them verifiably", async () => {
		const authorization = await buildVapidAuthorization(RFC8292_ENDPOINT, VAPID, {
			nowSeconds: 1453523768 - VAPID_JWT_LIFETIME_SECONDS,
		});
		const match = /^vapid t=([^,]+), k=(.+)$/.exec(authorization);
		expect(match).not.toBeNull();
		const jwt = match![1];
		expect(match![2]).toBe(RFC8291.senderPublic);
		const [header, claims, signature] = jwt.split(".");
		expect(header).toBe(RFC8292_HEADER);
		expect(claims).toBe(RFC8292_CLAIMS);

		const publicBytes = decodeBase64Url(RFC8291.senderPublic)!;
		const publicKey = await crypto.subtle.importKey(
			"jwk",
			{
				kty: "EC",
				crv: "P-256",
				x: encodeBase64Url(publicBytes.slice(1, 33)),
				y: encodeBase64Url(publicBytes.slice(33, 65)),
			},
			{ name: "ECDSA", namedCurve: "P-256" },
			false,
			["verify"]
		);
		const signatureBytes = decodeBase64Url(signature)!;
		expect(signatureBytes.length).toBe(64);
		expect(
			await crypto.subtle.verify(
				{ name: "ECDSA", hash: "SHA-256" },
				publicKey,
				signatureBytes,
				new TextEncoder().encode(`${header}.${claims}`)
			)
		).toBe(true);

		// A different P-256 key must not verify it.
		const uaPublic = decodeBase64Url(RFC8291.uaPublic)!;
		const otherKey = await crypto.subtle.importKey(
			"jwk",
			{
				kty: "EC",
				crv: "P-256",
				x: encodeBase64Url(uaPublic.slice(1, 33)),
				y: encodeBase64Url(uaPublic.slice(33, 65)),
			},
			{ name: "ECDSA", namedCurve: "P-256" },
			false,
			["verify"]
		);
		expect(
			await crypto.subtle.verify(
				{ name: "ECDSA", hash: "SHA-256" },
				otherKey,
				signatureBytes,
				new TextEncoder().encode(`${header}.${claims}`)
			)
		).toBe(false);
	});

	it("bind the audience to the endpoint origin", async () => {
		const authorization = await buildVapidAuthorization(
			"https://fcm.googleapis.com/fcm/send/abc",
			VAPID,
			{ nowSeconds: 1_700_000_000 }
		);
		const jwt = /^vapid t=([^,]+), k=/.exec(authorization)![1];
		const claims = JSON.parse(new TextDecoder().decode(decodeBase64Url(jwt.split(".")[1])!)) as {
			aud: string;
			exp: number;
			sub: string;
		};
		expect(claims.aud).toBe("https://fcm.googleapis.com");
		expect(claims.sub).toBe("mailto:push@example.com");
		expect(claims.exp).toBe(1_700_000_000 + VAPID_JWT_LIFETIME_SECONDS);
	});
});

describe("Web Push config", () => {
	it("is off unless all three settings are complete and the key pair matches", async () => {
		expect(await resolveWebPushConfig(undefined)).toBeNull();
		expect(await resolveWebPushConfig({})).toBeNull();
		expect(await resolveWebPushConfig({ publicKey: VAPID.publicKey })).toBeNull();
		expect(await resolveWebPushConfig({ ...VAPID, privateKey: "" })).toBeNull();
		expect(
			await resolveWebPushConfig({ ...VAPID, subject: "http://example.com/contact" })
		).toBeNull();
		expect(await resolveWebPushConfig({ ...VAPID, subject: "push@example.com" })).toBeNull();
		// A valid public key paired with someone else's private key is rejected.
		expect(
			await resolveWebPushConfig({
				...VAPID,
				privateKey: "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94",
			})
		).toBeNull();
		const config = await resolveWebPushConfig(VAPID);
		expect(config).toEqual({
			publicKey: RFC8291.senderPublic,
			privateKey: RFC8291.senderPrivate,
			subject: "mailto:push@example.com",
		});
	});

	it("reports the feature on GET /api/config/brand's feature contract", async () => {
		const env = {
			WORKSPACE_HUB: {},
			WEB_PUSH_PUBLIC_KEY: VAPID.publicKey,
			WEB_PUSH_PRIVATE_KEY: VAPID.privateKey,
			WEB_PUSH_SUBJECT: VAPID.subject,
		} as unknown as Parameters<typeof featureConfig>[0];
		expect(await featureConfig(env)).toEqual({
			realtime: { enabled: true },
			webPush: { enabled: true, publicKey: RFC8291.senderPublic },
		});
	});
});

describe("push endpoint allowlist (SSRF validation)", () => {
	it.each([
		"https://fcm.googleapis.com/fcm/send/abc123",
		"https://updates.push.services.mozilla.com/wpush/v2/gAAAA",
		"https://web.push.apple.com/Q123",
		"https://wns2-by3p.notify.windows.com/w/?token=abc",
	])("accepts %s", (endpoint) => {
		expect(normalizePushEndpoint(endpoint)).toBe(endpoint);
	});

	it.each([
		["plain http", "http://fcm.googleapis.com/fcm/send/abc"],
		["unknown host", "https://evil.example.com/fcm/send/abc"],
		["suffix spoof", "https://fcm.googleapis.com.evil.example/fcm/send/abc"],
		["userinfo", "https://user:pass@fcm.googleapis.com/fcm/send/abc"],
		["custom port", "https://fcm.googleapis.com:8443/fcm/send/abc"],
		["bare origin", "https://fcm.googleapis.com/"],
		["fragment", "https://fcm.googleapis.com/fcm/send/abc#frag"],
		["not a url", "not-a-url"],
		["too long", `https://fcm.googleapis.com/${"a".repeat(2048)}`],
	])("rejects %s", (_label, endpoint) => {
		expect(normalizePushEndpoint(endpoint)).toBeNull();
	});
});

describe("subscription key validation", () => {
	it("accepts a P-256 public key and a 16-byte auth secret", async () => {
		const keys = await generateSubscriptionKeys();
		const result = await validateSubscriptionKeys(keys.p256dh, keys.auth);
		expect(result).toMatchObject({
			ok: true,
			p256dh: keys.p256dh,
			auth: keys.auth,
		});
	});

	it("rejects malformed, wrong-length and off-curve keys", async () => {
		const keys = await generateSubscriptionKeys();
		expect(await validateSubscriptionKeys("not-base64", keys.auth)).toMatchObject({
			ok: false,
			field: "keys.p256dh",
		});
		expect(
			await validateSubscriptionKeys(encodeBase64Url(new Uint8Array(64)), keys.auth)
		).toMatchObject({ ok: false, field: "keys.p256dh" });
		const offCurve = new Uint8Array(65);
		offCurve[0] = 4;
		expect(await validateSubscriptionKeys(encodeBase64Url(offCurve), keys.auth)).toMatchObject({
			ok: false,
			field: "keys.p256dh",
		});
		expect(await validateSubscriptionKeys(keys.p256dh, "AAAA")).toMatchObject({
			ok: false,
			field: "keys.auth",
		});
	});
});

describe("deliverWebPush", () => {
	it("POSTs aes128gcm with VAPID auth, TTL and no redirect following", async () => {
		const keys = await generateSubscriptionKeys();
		const fetchImpl = vi.fn(async () => new Response(null, { status: 201 }));
		const result = await deliverWebPush({
			subscription: {
				endpoint: "https://fcm.googleapis.com/fcm/send/abc",
				p256dh: keys.p256dh,
				auth: keys.auth,
			},
			payload: JSON.stringify({
				kind: "assignment",
				path: `/issues/view?id=${crypto.randomUUID()}`,
			}),
			config: (await resolveWebPushConfig(VAPID))!,
			fetchImpl: fetchImpl as unknown as typeof fetch,
		});
		expect(result).toEqual({ ok: true, status: 201, retired: false });
		expect(fetchImpl).toHaveBeenCalledTimes(1);
		const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
		expect(url).toBe("https://fcm.googleapis.com/fcm/send/abc");
		expect(init.method).toBe("POST");
		expect(init.redirect).toBe("manual");
		const headers = init.headers as Record<string, string>;
		expect(headers["Content-Encoding"]).toBe("aes128gcm");
		expect(headers.TTL).toBe("3600");
		expect(headers.Authorization).toMatch(
			/^vapid t=eyJ0eXAiOiJKV1QiLCJhbGciOiJFUzI1NiJ9\.[^.]+\.[A-Za-z0-9_-]+, k=BP4z9/
		);
		expect(init.body).toBeInstanceOf(Uint8Array);
	});

	it("reports 404/410 as retired and other failures as non-retired", async () => {
		const keys = await generateSubscriptionKeys();
		const config = (await resolveWebPushConfig(VAPID))!;
		const sub = {
			endpoint: "https://fcm.googleapis.com/fcm/send/abc",
			p256dh: keys.p256dh,
			auth: keys.auth,
		};
		for (const status of [404, 410]) {
			const result = await deliverWebPush({
				subscription: sub,
				payload: "{}",
				config,
				fetchImpl: (async () => new Response(null, { status })) as typeof fetch,
			});
			expect(result).toEqual({ ok: false, status, retired: true });
		}
		for (const status of [302, 429, 500]) {
			const result = await deliverWebPush({
				subscription: sub,
				payload: "{}",
				config,
				fetchImpl: (async () => new Response(null, { status })) as typeof fetch,
			});
			expect(result).toEqual({ ok: false, status, retired: false });
		}
		const network = await deliverWebPush({
			subscription: sub,
			payload: "{}",
			config,
			fetchImpl: (async () => {
				throw new Error("network down");
			}) as typeof fetch,
		});
		expect(network).toEqual({ ok: false, status: null, retired: false });
	});

	it("never calls fetch for an endpoint outside the allowlist", async () => {
		const keys = await generateSubscriptionKeys();
		const fetchImpl = vi.fn();
		const result = await deliverWebPush({
			subscription: {
				endpoint: "https://evil.example.com/push",
				p256dh: keys.p256dh,
				auth: keys.auth,
			},
			payload: "{}",
			config: (await resolveWebPushConfig(VAPID))!,
			fetchImpl: fetchImpl as unknown as typeof fetch,
		});
		expect(result).toEqual({ ok: false, status: null, retired: false });
		expect(fetchImpl).not.toHaveBeenCalled();
	});
});
