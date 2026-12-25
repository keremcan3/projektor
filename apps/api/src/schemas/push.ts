import { z } from "zod";

// RFC #613: browser Web Push request schemas. Human-only, REST-only operations — they
// are deliberately not MCP tools (an agent cannot register or own a push device).
// Field sizes are bounded; the service re-checks the endpoint allowlist and the P-256
// key material (this schema only enforces shape).

const BASE64URL = /^[A-Za-z0-9_-]+={0,2}$/;
const MAX_EXPIRATION_MS = 4_102_444_800_000; // 2100-01-01

export const PushEndpointSchema = z
	.object({
		endpoint: z.string().trim().min(1).max(2048),
	})
	.strict();

export const PushSubscriptionKeysSchema = z
	.object({
		p256dh: z.string().min(80).max(128).regex(BASE64URL, "Expected base64url key material"),
		auth: z.string().min(20).max(32).regex(BASE64URL, "Expected base64url key material"),
	})
	.strict();

export const RegisterPushSubscriptionSchema = z
	.object({
		endpoint: z.string().trim().min(1).max(2048),
		expirationTime: z
			.number()
			.int()
			.min(0)
			.max(MAX_EXPIRATION_MS)
			.nullable()
			.optional()
			.default(null),
		keys: PushSubscriptionKeysSchema,
	})
	.strict();

export const RemovePushSubscriptionSchema = PushEndpointSchema;
export const CheckPushSubscriptionSchema = PushEndpointSchema;

export const RevokePushSubscriptionsSchema = z
	.object({
		email: z.string().trim().email().max(320),
	})
	.strict();

export const PushProjectPreferenceSchema = z
	.object({
		enabled: z.boolean(),
	})
	.strict();
