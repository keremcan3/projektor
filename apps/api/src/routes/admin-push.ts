import type { HonoEnv } from "@projektor/types";
import { Hono } from "hono";
import { jsonBody } from "../http/body";
import { serviceErrToResponse } from "../http/error-adapter";
import { requireInteractiveHuman } from "../middleware/auth";
import { revokePushSubscriptions } from "../services/push";
import { ctxFromHono } from "../services/types";
import { pushRateLimited } from "./push";

// RFC #613 / finding 6: deployment-admin offboarding for browser Web Push. Deliberately
// REST-only (no MCP tool) and human-session-only, behind the normal auth + workspace
// middleware like every other /api/admin route. The service repeats both the human and
// ADMIN_EMAILS checks and deletes push subscriptions only; it never removes memberships,
// API tokens, OAuth grants or notification preferences.

const router = new Hono<HonoEnv>();

const HUMAN_PUSH_REQUIRED =
	"Web Push notifications can only be managed from a signed-in browser session, not with an API token or connected app.";
const MAX_PUSH_BODY_BYTES = 4096;

router.post("/push/revoke", async (c) => {
	const denied = requireInteractiveHuman(c, HUMAN_PUSH_REQUIRED);
	if (denied) return denied;
	const limited = await pushRateLimited(c, "admin-revoke");
	if (limited) return limited;
	try {
		const ctx = ctxFromHono(c);
		return c.json(
			await revokePushSubscriptions(ctx, await jsonBody(c, { maxBytes: MAX_PUSH_BODY_BYTES }))
		);
	} catch (e) {
		return serviceErrToResponse(c, e);
	}
});

export { router as adminPushRouter };
