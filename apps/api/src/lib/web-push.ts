// RFC #613: native Web Push (RFC 8030) with VAPID (RFC 8292) and aes128gcm message
// encryption (RFC 8291/8188), implemented on Web Crypto so no dependency is needed.
//
// Everything here is pure crypto/validation (no D1, no logging of endpoints, keys or
// payloads): services/push.ts owns storage and delivery policy.

import type { Env } from "@projektor/types";

/** Raw, unvalidated Web Push settings from the Worker env. */
export interface WebPushEnvConfig {
	publicKey?: string;
	privateKey?: string;
	subject?: string;
}

/** Validated Web Push settings. Keys are canonical base64url (no padding). */
export interface WebPushConfig {
	publicKey: string;
	privateKey: string;
	subject: string;
}

// Raw Web Push settings are attached to a request context out-of-band, keyed by the ctx
// object, so they never appear as properties on ServiceCtx/PluginContext: that object is
// handed to plugin MCP tool handlers, and PROJ-928 forbids raw env/secrets on it.
const contextWebPush = new WeakMap<object, WebPushEnvConfig>();

/** Attach a request context's unvalidated Web Push settings without adding a property. */
export function registerWebPushEnv(ctx: object, env: WebPushEnvConfig): void {
	contextWebPush.set(ctx, env);
}

/** The unvalidated Web Push settings attached to a service context, if any. */
export function webPushEnvFor(ctx: object): WebPushEnvConfig | undefined {
	return contextWebPush.get(ctx);
}

export const WEB_PUSH_TTL_SECONDS = 3600;
export const WEB_PUSH_TIMEOUT_MS = 8000;
export const VAPID_JWT_LIFETIME_SECONDS = 12 * 3600;

// Narrow operator allowlist of browser push services (SSRF control: only these hosts,
// HTTPS only, no redirects, no userinfo, no custom port). A deployment that needs a
// different push gateway must add it here deliberately.
const ALLOWED_PUSH_HOSTS = new Set([
	"fcm.googleapis.com", // Chrome / Chromium / Edge (Chromium)
	"updates.push.services.mozilla.com", // Firefox
	"web.push.apple.com", // Safari (macOS / iOS Home Screen web apps)
]);
const WNS_PUSH_HOST = /^wns2-[a-z0-9-]+\.notify\.windows\.com$/;

const BASE64URL_RE = /^[A-Za-z0-9_-]+={0,2}$/;
const UTF8 = new TextEncoder();

export function decodeBase64Url(value: string): Uint8Array | null {
	if (!BASE64URL_RE.test(value)) return null;
	const unpadded = value.replace(/=+$/, "");
	if (unpadded.length === 0 || unpadded.length % 4 === 1) return null;
	try {
		const padded =
			unpadded.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (unpadded.length % 4)) % 4);
		const binary = atob(padded);
		const bytes = new Uint8Array(binary.length);
		for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
		return bytes;
	} catch {
		return null;
	}
}

export function encodeBase64Url(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function concatBytes(...parts: readonly Uint8Array[]): Uint8Array {
	const total = parts.reduce((sum, part) => sum + part.length, 0);
	const out = new Uint8Array(total);
	let offset = 0;
	for (const part of parts) {
		out.set(part, offset);
		offset += part.length;
	}
	return out;
}

function toBase64UrlUtf8(value: string): string {
	return encodeBase64Url(UTF8.encode(value));
}

/** HTTPS only, exact known push-service host, no userinfo/custom port/fragment. */
export function normalizePushEndpoint(raw: string): string | null {
	if (typeof raw !== "string") return null;
	const trimmed = raw.trim();
	if (trimmed.length === 0 || trimmed.length > 2048) return null;
	let url: URL;
	try {
		url = new URL(trimmed);
	} catch {
		return null;
	}
	if (url.protocol !== "https:") return null;
	if (url.username || url.password) return null;
	if (url.port !== "") return null;
	const host = url.hostname.toLowerCase();
	if (!ALLOWED_PUSH_HOSTS.has(host) && !WNS_PUSH_HOST.test(host)) return null;
	// A real subscription always names a resource; a bare origin is not a push endpoint.
	if (url.pathname.length < 2) return null;
	if (url.hash) return null;
	const href = url.href;
	return href.length <= 2048 ? href : null;
}

export type SubscriptionKeyCheck =
	| {
			ok: true;
			p256dh: string;
			auth: string;
			uaPublicKey: Uint8Array;
			authSecret: Uint8Array;
	  }
	| { ok: false; field: "keys.p256dh" | "keys.auth"; message: string };

/**
 * Decode and validate the browser subscription keys: p256dh is an uncompressed P-256
 * point (validated by Web Crypto, so an off-curve point is rejected) and auth is 16
 * bytes. Errors are generic and never echo key material.
 */
export async function validateSubscriptionKeys(
	p256dhInput: string,
	authInput: string
): Promise<SubscriptionKeyCheck> {
	const publicBytes = decodeBase64Url(p256dhInput);
	if (!publicBytes) {
		return { ok: false, field: "keys.p256dh", message: "Invalid subscription public key" };
	}
	if (publicBytes.length !== 65 || publicBytes[0] !== 4) {
		return { ok: false, field: "keys.p256dh", message: "Invalid subscription public key" };
	}
	try {
		await crypto.subtle.importKey(
			"raw",
			publicBytes,
			{ name: "ECDH", namedCurve: "P-256" },
			false,
			[]
		);
	} catch {
		return { ok: false, field: "keys.p256dh", message: "Invalid subscription public key" };
	}
	const authSecret = decodeBase64Url(authInput);
	if (!authSecret) {
		return { ok: false, field: "keys.auth", message: "Invalid subscription auth secret" };
	}
	if (authSecret.length !== 16) {
		return { ok: false, field: "keys.auth", message: "Invalid subscription auth secret" };
	}
	return {
		ok: true,
		p256dh: encodeBase64Url(publicBytes),
		auth: encodeBase64Url(authSecret),
		uaPublicKey: publicBytes,
		authSecret,
	};
}

function ecJwk(publicBytes: Uint8Array, privateBytes: Uint8Array | null): JsonWebKey {
	return {
		kty: "EC",
		crv: "P-256",
		x: encodeBase64Url(publicBytes.slice(1, 33)),
		y: encodeBase64Url(publicBytes.slice(33, 65)),
		...(privateBytes ? { d: encodeBase64Url(privateBytes) } : {}),
		ext: true,
	};
}

async function hmacSha256(key: Uint8Array, message: Uint8Array): Promise<Uint8Array> {
	const hmacKey = await crypto.subtle.importKey(
		"raw",
		key,
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"]
	);
	return new Uint8Array(await crypto.subtle.sign("HMAC", hmacKey, message));
}

export interface EncryptWebPushInput {
	plaintext: Uint8Array;
	uaPublicKey: Uint8Array;
	authSecret: Uint8Array;
	/** Fixed sender key pair for test vectors; generated fresh when omitted. */
	senderPrivateKey?: Uint8Array;
	senderPublicKey?: Uint8Array;
	/** Fixed salt for test vectors; random 16 bytes when omitted. */
	salt?: Uint8Array;
}

/**
 * RFC 8291 / RFC 8188 aes128gcm encryption of a single push record. The returned bytes
 * are the complete request body (86-byte header + ciphertext).
 */
export async function encryptWebPushPayload(input: EncryptWebPushInput): Promise<Uint8Array> {
	let senderPrivateKey: CryptoKey;
	let senderPublicKey: Uint8Array;
	if (input.senderPrivateKey && input.senderPublicKey) {
		senderPublicKey = input.senderPublicKey;
		senderPrivateKey = await crypto.subtle.importKey(
			"jwk",
			ecJwk(senderPublicKey, input.senderPrivateKey),
			{ name: "ECDH", namedCurve: "P-256" },
			false,
			["deriveBits"]
		);
	} else {
		const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
			"deriveBits",
		])) as CryptoKeyPair;
		senderPrivateKey = pair.privateKey;
		senderPublicKey = new Uint8Array(
			(await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer
		);
	}
	const salt = input.salt ?? crypto.getRandomValues(new Uint8Array(16));

	const uaKey = await crypto.subtle.importKey(
		"raw",
		input.uaPublicKey,
		{ name: "ECDH", namedCurve: "P-256" },
		false,
		[]
	);
	const sharedSecret = new Uint8Array(
		await crypto.subtle.deriveBits(
			// workers-types spells ECDH's `public` parameter `$public`; the runtime
			// (and WebCrypto) expects `public`.
			{ name: "ECDH", public: uaKey } as unknown as SubtleCryptoDeriveKeyAlgorithm,
			senderPrivateKey,
			256
		)
	);

	// HKDF-Extract(salt=auth_secret, IKM=ecdh_secret) then HKDF-Expand(PRK_key, key_info, 32).
	const prkKey = await hmacSha256(input.authSecret, sharedSecret);
	const keyInfo = concatBytes(
		UTF8.encode("WebPush: info"),
		new Uint8Array([0]),
		input.uaPublicKey,
		senderPublicKey
	);
	const ikm = await hmacSha256(prkKey, concatBytes(keyInfo, new Uint8Array([1])));

	// RFC 8188 content encryption key and nonce.
	const prk = await hmacSha256(salt, ikm);
	const cek = (
		await hmacSha256(
			prk,
			concatBytes(UTF8.encode("Content-Encoding: aes128gcm"), new Uint8Array([0, 1]))
		)
	).slice(0, 16);
	const nonce = (
		await hmacSha256(
			prk,
			concatBytes(UTF8.encode("Content-Encoding: nonce"), new Uint8Array([0, 1]))
		)
	).slice(0, 12);

	const aesKey = await crypto.subtle.importKey("raw", cek, { name: "AES-GCM" }, false, ["encrypt"]);
	const recordPlaintext = concatBytes(input.plaintext, new Uint8Array([2]));
	const ciphertext = new Uint8Array(
		await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aesKey, recordPlaintext)
	);

	const recordSize = new Uint8Array(4);
	new DataView(recordSize.buffer).setUint32(0, 4096);
	const header = concatBytes(
		salt,
		recordSize,
		new Uint8Array([senderPublicKey.length]),
		senderPublicKey
	);
	return concatBytes(header, ciphertext);
}

async function importVapidSigningKey(config: WebPushConfig): Promise<CryptoKey> {
	const publicBytes = decodeBase64Url(config.publicKey);
	const privateBytes = decodeBase64Url(config.privateKey);
	if (!publicBytes || !privateBytes) throw new Error("Invalid VAPID keys");
	return crypto.subtle.importKey(
		"jwk",
		ecJwk(publicBytes, privateBytes),
		{ name: "ECDSA", namedCurve: "P-256" },
		false,
		["sign"]
	);
}

/**
 * RFC 8292 `Authorization: vapid t=<JWT>, k=<public key>`. The JWT is ES256 with
 * `aud` = the push resource origin, `exp` <= 24h ahead, and the configured `sub`.
 */
export async function buildVapidAuthorization(
	endpoint: string,
	config: WebPushConfig,
	opts?: Readonly<{ nowSeconds?: number }>
): Promise<string> {
	const origin = new URL(endpoint).origin;
	const now = Math.floor(opts?.nowSeconds ?? Date.now() / 1000);
	const header = toBase64UrlUtf8(JSON.stringify({ typ: "JWT", alg: "ES256" }));
	const claims = toBase64UrlUtf8(
		JSON.stringify({ aud: origin, exp: now + VAPID_JWT_LIFETIME_SECONDS, sub: config.subject })
	);
	const signingInput = `${header}.${claims}`;
	const signature = new Uint8Array(
		await crypto.subtle.sign(
			{ name: "ECDSA", hash: "SHA-256" },
			await importVapidSigningKey(config),
			UTF8.encode(signingInput)
		)
	);
	return `vapid t=${signingInput}.${encodeBase64Url(signature)}, k=${config.publicKey}`;
}

function validSubject(subject: string): boolean {
	if (subject.length === 0 || subject.length > 512 || /\s/.test(subject)) return false;
	const lower = subject.toLowerCase();
	if (lower.startsWith("mailto:")) return /^mailto:[^@\s]+@[^@\s]+$/.test(subject);
	if (lower.startsWith("https://")) {
		try {
			return new URL(subject).protocol === "https:";
		} catch {
			return false;
		}
	}
	return false;
}

async function verifyVapidKeyPair(
	publicBytes: Uint8Array,
	privateBytes: Uint8Array
): Promise<boolean> {
	try {
		const privateKey = await crypto.subtle.importKey(
			"jwk",
			ecJwk(publicBytes, privateBytes),
			{ name: "ECDSA", namedCurve: "P-256" },
			false,
			["sign"]
		);
		const publicKey = await crypto.subtle.importKey(
			"jwk",
			ecJwk(publicBytes, null),
			{ name: "ECDSA", namedCurve: "P-256" },
			false,
			["verify"]
		);
		const challenge = UTF8.encode("projektor-vapid-key-check");
		const signature = await crypto.subtle.sign(
			{ name: "ECDSA", hash: "SHA-256" },
			privateKey,
			challenge
		);
		return await crypto.subtle.verify(
			{ name: "ECDSA", hash: "SHA-256" },
			publicKey,
			signature,
			challenge
		);
	} catch {
		return false;
	}
}

const configCache = new Map<string, WebPushConfig | null>();
const CONFIG_CACHE_MAX = 8;

/**
 * Validate the three WEB_PUSH_* settings. The feature is off (returns null) unless all
 * three are present, the keys are well-formed P-256 values for the same pair, and the
 * subject is a mailto: or https: URI. Results are cached per settings tuple.
 */
export async function resolveWebPushConfig(
	raw: WebPushEnvConfig | undefined
): Promise<WebPushConfig | null> {
	const publicKey = raw?.publicKey?.trim();
	const privateKey = raw?.privateKey?.trim();
	const subject = raw?.subject?.trim();
	if (!publicKey || !privateKey || !subject) return null;
	const cacheKey = `${publicKey}\n${privateKey}\n${subject}`;
	if (configCache.has(cacheKey)) return configCache.get(cacheKey) ?? null;

	let config: WebPushConfig | null = null;
	try {
		const publicBytes = decodeBase64Url(publicKey);
		const privateBytes = decodeBase64Url(privateKey);
		if (
			publicBytes &&
			publicBytes.length === 65 &&
			publicBytes[0] === 4 &&
			privateBytes &&
			privateBytes.length === 32 &&
			validSubject(subject)
		) {
			// Validates the point is on P-256 before the pair check.
			await crypto.subtle.importKey(
				"raw",
				publicBytes,
				{ name: "ECDH", namedCurve: "P-256" },
				false,
				[]
			);
			if (await verifyVapidKeyPair(publicBytes, privateBytes)) {
				config = {
					publicKey: encodeBase64Url(publicBytes),
					privateKey: encodeBase64Url(privateBytes),
					subject,
				};
			}
		}
	} catch {
		config = null;
	}
	if (configCache.size >= CONFIG_CACHE_MAX) configCache.clear();
	configCache.set(cacheKey, config);
	return config;
}

/** Settings from the Worker env, unvalidated. */
export function webPushEnvFrom(
	env: Pick<Env, "WEB_PUSH_PUBLIC_KEY" | "WEB_PUSH_PRIVATE_KEY" | "WEB_PUSH_SUBJECT">
): WebPushEnvConfig {
	return {
		publicKey: env.WEB_PUSH_PUBLIC_KEY,
		privateKey: env.WEB_PUSH_PRIVATE_KEY,
		subject: env.WEB_PUSH_SUBJECT,
	};
}

export interface PushSubscriptionKeys {
	endpoint: string;
	p256dh: string;
	auth: string;
}

export interface DeliverWebPushInput {
	subscription: PushSubscriptionKeys;
	payload: string;
	config: WebPushConfig;
	nowSeconds?: number;
	timeoutMs?: number;
	fetchImpl?: typeof fetch;
}

export interface DeliverWebPushResult {
	ok: boolean;
	// HTTP status from the push service, or null for a network/timeout/validation failure.
	status: number | null;
	// 404/410: the browser or push service retired this subscription.
	retired: boolean;
}

/**
 * Sends one encrypted Web Push message. Never throws and never logs; redirects are not
 * followed (SSRF control) and the endpoint is re-checked against the allowlist.
 */
export async function deliverWebPush(input: DeliverWebPushInput): Promise<DeliverWebPushResult> {
	const { subscription, config } = input;
	const endpoint = normalizePushEndpoint(subscription.endpoint);
	if (!endpoint) return { ok: false, status: null, retired: false };
	const uaPublicKey = decodeBase64Url(subscription.p256dh);
	const authSecret = decodeBase64Url(subscription.auth);
	if (!uaPublicKey) {
		return { ok: false, status: null, retired: false };
	}
	if (uaPublicKey.length !== 65) {
		return { ok: false, status: null, retired: false };
	}
	if (!authSecret) {
		return { ok: false, status: null, retired: false };
	}
	if (authSecret.length !== 16) {
		return { ok: false, status: null, retired: false };
	}
	const payloadBytes = UTF8.encode(input.payload);
	// RFC 8291: at most 3993 octets of plaintext for a single 4096-octet record.
	if (payloadBytes.length > 3993) return { ok: false, status: null, retired: false };

	try {
		const authorization = await buildVapidAuthorization(endpoint, config, {
			...(input.nowSeconds !== undefined ? { nowSeconds: input.nowSeconds } : {}),
		});
		const body = await encryptWebPushPayload({
			plaintext: payloadBytes,
			uaPublicKey,
			authSecret,
		});
		const doFetch = input.fetchImpl ?? fetch;
		const response = await doFetch(endpoint, {
			method: "POST",
			redirect: "manual",
			headers: {
				"Content-Encoding": "aes128gcm",
				"Content-Type": "application/octet-stream",
				TTL: String(WEB_PUSH_TTL_SECONDS),
				Authorization: authorization,
			},
			body,
			signal: AbortSignal.timeout(input.timeoutMs ?? WEB_PUSH_TIMEOUT_MS),
		});
		return {
			ok: response.status >= 200 && response.status < 300,
			status: response.status,
			retired: response.status === 404 || response.status === 410,
		};
	} catch {
		return { ok: false, status: null, retired: false };
	}
}
