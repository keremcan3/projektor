import type { AuthInfo, HonoEnv, PluginContext, Role } from "@projektor/types";
import type { Context } from "hono";
import { suppliedOAuthHelpers } from "../lib/oauth-helpers";
import { registerRateLimiter } from "../lib/rate-limit-context";
import { mcpUsageQuery } from "../lib/usage";
import { registerWebPushEnv, webPushEnvFrom } from "../lib/web-push";
import { bumpRateCounter } from "../middleware/rate-limit";
import { parseFileClaimTtlSeconds } from "./file-claims";
import { revokeWorkspaceGrants } from "./oauth";
import { parseEmailSet } from "./provisioning";

// PROJ-889: one context type for REST and MCP — defined in @projektor/types as
// PluginContext (so MCPTool handlers receive it without casts) and aliased here.
// RFC #613: raw Web Push settings are attached out-of-band via registerWebPushEnv (a
// WeakMap in lib/web-push), never as a ctx property — this object is passed to plugin MCP
// tool handlers, and PROJ-928 forbids raw env/secrets on PluginContext.
export type ServiceCtx = PluginContext;

export function ctxFromHono(c: Context<HonoEnv>): ServiceCtx {
	const workspace = c.get("workspace") as { id: string; name: string; slug: string };
	const user = c.get("user") as { id: string; email?: string };
	const auth = c.get("auth") as AuthInfo | undefined;
	// PROJ-1210: services check ctx.role directly, so clamp it here as well as in access.ts.
	const role = auth?.method === "public" ? "viewer" : (c.get("role") as Role | undefined);
	const authKind = c.get("authKind") as "human" | "agent" | undefined;
	const ctx: ServiceCtx = {
		db: c.env.DB,
		kv: c.env.KV,
		r2: c.env.R2,
		workspaceId: workspace.id,
		workspaceSlug: workspace.slug,
		workspaceName: workspace.name,
		userId: user.id,
		role,
		authKind,
		auth,
		tokenWorkspaceId: c.get("tokenWorkspaceId") ?? undefined,
		workspaceHub: c.env.WORKSPACE_HUB,
		waitUntil: c.executionCtx?.waitUntil ? (p) => c.executionCtx.waitUntil(p) : undefined,
		revokeUserConnectors: async (userId) => {
			await revokeWorkspaceGrants(suppliedOAuthHelpers(c.env), userId, workspace.id);
		},
		// PROJ-928 fix-up: parsed once here (never the raw env — see PluginContext.config's
		// doc comment for why) so REST and MCP (both build their ctx via ctxFromHono) agree.
		config: {
			fileClaimTtlSeconds: parseFileClaimTtlSeconds(c.env.FILE_CLAIM_TTL_SECONDS),
			mcpUsage: mcpUsageQuery(c.env, workspace.id),
			defaultWorkspaceSlug: c.env.DEFAULT_WORKSPACE_SLUG ?? "projektor",
			deploymentAdmin:
				user.email !== undefined && parseEmailSet(c.env.ADMIN_EMAILS).has(user.email.toLowerCase()),
		},
	};
	registerWebPushEnv(ctx, webPushEnvFrom(c.env));
	// RFC #613: also attach only the narrow RATE_LIMITER bump capability, out-of-band, for
	// push coalescing — no env/binding becomes a readable ctx property.
	registerRateLimiter(ctx, (key, windowSecs) => bumpRateCounter(c.env, key, windowSecs));
	return ctx;
}
