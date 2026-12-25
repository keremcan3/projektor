import type { HonoEnv } from "@projektor/types";
import { Hono } from "hono";
import { jsonBody } from "../http/body";
import { serviceErrToResponse } from "../http/error-adapter";
import { requireInteractiveHuman } from "../middleware/auth";
import { bumpRateCounter } from "../middleware/rate-limit";
import {
	checkPushSubscription,
	listPushPreferences,
	registerPushSubscription,
	removePushSubscription,
	setPushPreference,
} from "../services/push";
import { ctxFromHono } from "../services/types";

// RFC #613: browser Web Push management. Deliberately REST-only (no MCP tools) and
// limited to an interactive browser session: an API token, OAuth grant or the shared
// public viewer can never register a device, read preferences or be a push recipient.
// These routes sit behind the normal auth + workspace middleware, so X-Workspace-Slug
// (custom header => same-origin/CORS preflight) remains the CSRF boundary.

const router = new Hono<HonoEnv>();

const HUMAN_PUSH_REQUIRED =
	"Web Push notifications can only be managed from a signed-in browser session, not with an API token or connected app.";
const MAX_PUSH_BODY_BYTES = 4096;
const PUSH_RATE_LIMIT_MAX = 30;
const PUSH_RATE_LIMIT_WINDOW_SECS = 60;

export async function pushRateLimited(
	c: Parameters<typeof ctxFromHono>[0],
	action: string
): Promise<Response | null> {
	const user = c.get("user") as { id: string } | undefined;
	if (!user) return null;
	try {
		const count = await bumpRateCounter(
			c.env,
			`push:${action}:${user.id}`,
			PUSH_RATE_LIMIT_WINDOW_SECS
		);
		if (count > PUSH_RATE_LIMIT_MAX) {
			return c.json({ error: "Too Many Requests" }, 429);
		}
	} catch (err) {
		// Same policy as the global limiter: a limiter outage must not fail a request.
		console.error("push rate-limit counter unavailable, failing open", { err: String(err) });
	}
	return null;
}

router.post("/subscriptions", async (c) => {
	const denied = requireInteractiveHuman(c, HUMAN_PUSH_REQUIRED);
	if (denied) return denied;
	const limited = await pushRateLimited(c, "register");
	if (limited) return limited;
	try {
		const ctx = ctxFromHono(c);
		return c.json(
			await registerPushSubscription(ctx, await jsonBody(c, { maxBytes: MAX_PUSH_BODY_BYTES }))
		);
	} catch (e) {
		return serviceErrToResponse(c, e);
	}
});

router.post("/subscriptions/remove", async (c) => {
	const denied = requireInteractiveHuman(c, HUMAN_PUSH_REQUIRED);
	if (denied) return denied;
	const limited = await pushRateLimited(c, "remove");
	if (limited) return limited;
	try {
		const ctx = ctxFromHono(c);
		return c.json(
			await removePushSubscription(ctx, await jsonBody(c, { maxBytes: MAX_PUSH_BODY_BYTES }))
		);
	} catch (e) {
		return serviceErrToResponse(c, e);
	}
});

// Response contract: `{ owned: boolean, deliveryPaused: boolean }` — no endpoint or key
// material is echoed. `deliveryPaused` is true when the signed-in user owns the endpoint
// but the sender is skipping it after MAX_PUSH_FAILURES consecutive failures; re-registering
// the same endpoint clears that state.
router.post("/subscriptions/check", async (c) => {
	const denied = requireInteractiveHuman(c, HUMAN_PUSH_REQUIRED);
	if (denied) return denied;
	const limited = await pushRateLimited(c, "check");
	if (limited) return limited;
	try {
		const ctx = ctxFromHono(c);
		return c.json(
			await checkPushSubscription(ctx, await jsonBody(c, { maxBytes: MAX_PUSH_BODY_BYTES }))
		);
	} catch (e) {
		return serviceErrToResponse(c, e);
	}
});

router.get("/preferences", async (c) => {
	const denied = requireInteractiveHuman(c, HUMAN_PUSH_REQUIRED);
	if (denied) return denied;
	const limited = await pushRateLimited(c, "preferences");
	if (limited) return limited;
	try {
		return c.json(await listPushPreferences(ctxFromHono(c)));
	} catch (e) {
		return serviceErrToResponse(c, e);
	}
});

router.put("/preferences/:projectId", async (c) => {
	const denied = requireInteractiveHuman(c, HUMAN_PUSH_REQUIRED);
	if (denied) return denied;
	const limited = await pushRateLimited(c, "preference");
	if (limited) return limited;
	try {
		const ctx = ctxFromHono(c);
		return c.json(
			await setPushPreference(
				ctx,
				c.req.param("projectId") ?? "",
				await jsonBody(c, { maxBytes: MAX_PUSH_BODY_BYTES })
			)
		);
	} catch (e) {
		return serviceErrToResponse(c, e);
	}
});

export { router as pushRouter };
