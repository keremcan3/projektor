import { index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { users, workspaces } from "./core";
import { projects } from "./issues";

// RFC #613: opt-in browser Web Push. A device subscription belongs to the signed-in
// person and is bound to the workspace/site it was registered on; endpoint is globally
// unique (one browser endpoint is bound to one user and one workspace at a time, and a
// same-user re-registration rebinds it). Preferences are the per-workspace/project switch.
// No content or delivery history is stored.
export const pushSubscriptions = sqliteTable(
	"push_subscriptions",
	{
		id: text("id").primaryKey(),
		workspaceId: text("workspace_id")
			.notNull()
			.references(() => workspaces.id, { onDelete: "cascade" }),
		userId: text("user_id")
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		endpoint: text("endpoint").notNull().unique(),
		p256dh: text("p256dh").notNull(),
		auth: text("auth").notNull(),
		// PushSubscription.expirationTime in ms, or NULL for "no expiry".
		expirationTime: integer("expiration_time"),
		createdAt: integer("created_at").notNull(),
		updatedAt: integer("updated_at").notNull(),
		// Updated only on a state change (recovery from failure), never on a healthy send:
		// RFC #613's cost constraint forbids a D1 write per successful delivery.
		lastSuccessAt: integer("last_success_at"),
		lastFailureAt: integer("last_failure_at"),
		lastStatusCode: integer("last_status_code"),
		failureCount: integer("failure_count").notNull().default(0),
	},
	(t) => ({
		userIdx: index("push_subscriptions_user_idx").on(t.userId),
		wsUserIdx: index("push_subscriptions_ws_user_idx").on(t.workspaceId, t.userId),
	})
);

// Per-project notification switch for a signed-in user. A missing row means enabled
// (default true), so only explicit opt-outs/opt-ins are stored.
export const pushProjectPreferences = sqliteTable(
	"push_project_preferences",
	{
		workspaceId: text("workspace_id")
			.notNull()
			.references(() => workspaces.id, { onDelete: "cascade" }),
		userId: text("user_id")
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		projectId: text("project_id")
			.notNull()
			.references(() => projects.id, { onDelete: "cascade" }),
		enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
		updatedAt: integer("updated_at").notNull(),
	},
	(t) => ({
		pk: primaryKey({ columns: [t.workspaceId, t.userId, t.projectId] }),
		projectIdx: index("push_project_preferences_project_idx").on(t.workspaceId, t.projectId),
		userIdx: index("push_project_preferences_user_idx").on(t.workspaceId, t.userId),
	})
);
