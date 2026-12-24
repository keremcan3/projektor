import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { deriveBrandMark } from "../routes/config";

// Fixed RFC 8291 sender key pair used as a VAPID test pair (see test/web-push.test.ts).
const VAPID_PUBLIC =
	"BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8";
const VAPID_PRIVATE = "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw";

describe("GET /api/config/brand", () => {
	it("reflects configured BRAND_* vars, deriving the mark and defaulting unset fields (open, no auth)", async () => {
		const res = await SELF.fetch("http://localhost/api/config/brand");
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			name: "Test Brand",
			mark: "T",
			accent: "#123456",
			onAccent: null,
			logoUrl: null,
			features: {
				realtime: { enabled: false },
				webPush: { enabled: false, publicKey: null },
			},
		});
	});

	it("reports webPush enabled with the public key only when all WEB_PUSH_* vars are set, still cached", async () => {
		const previous = {
			publicKey: env.WEB_PUSH_PUBLIC_KEY,
			privateKey: env.WEB_PUSH_PRIVATE_KEY,
			subject: env.WEB_PUSH_SUBJECT,
		};
		env.WEB_PUSH_PUBLIC_KEY = VAPID_PUBLIC;
		env.WEB_PUSH_PRIVATE_KEY = VAPID_PRIVATE;
		env.WEB_PUSH_SUBJECT = "mailto:push@example.com";
		try {
			const res = await SELF.fetch("http://localhost/api/config/brand");
			expect(res.status).toBe(200);
			expect(res.headers.get("Cache-Control")).toBe("public, max-age=300");
			const body = (await res.json()) as {
				features: {
					realtime: { enabled: boolean };
					webPush: { enabled: boolean; publicKey: string | null };
				};
			};
			expect(body.features.webPush).toEqual({ enabled: true, publicKey: VAPID_PUBLIC });
			expect(body.features.realtime).toEqual({ enabled: false });
		} finally {
			env.WEB_PUSH_PUBLIC_KEY = previous.publicKey;
			env.WEB_PUSH_PRIVATE_KEY = previous.privateKey;
			env.WEB_PUSH_SUBJECT = previous.subject;
		}
	});
});

describe("deriveBrandMark", () => {
	it("uppercases the first character of the brand name", () => {
		expect(deriveBrandMark("acme")).toBe("A");
	});

	it("falls back to P for an empty or whitespace-only name", () => {
		expect(deriveBrandMark("   ")).toBe("P");
		expect(deriveBrandMark("")).toBe("P");
	});

	it("keeps an astral-plane leading character intact instead of splitting its surrogate pair", () => {
		expect(deriveBrandMark("🚀 Acme")).toBe("🚀");
	});
});
