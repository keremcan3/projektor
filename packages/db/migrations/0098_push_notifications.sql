-- RFC #613: opt-in browser Web Push. Two small tables only: device subscriptions
-- (one row per browser push endpoint, bound to the signed-in user and the workspace/site
-- it was registered on) and per-project notification preferences (a user's switch per
-- workspace project). No issue content, event log or notification history is stored;
-- successful sends do not write to D1.
CREATE TABLE push_subscriptions (
	id TEXT PRIMARY KEY,
	workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE cascade,
	user_id TEXT NOT NULL REFERENCES users(id) ON DELETE cascade,
	endpoint TEXT NOT NULL UNIQUE,
	p256dh TEXT NOT NULL,
	auth TEXT NOT NULL,
	expiration_time INTEGER,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	last_success_at INTEGER,
	last_failure_at INTEGER,
	last_status_code INTEGER,
	failure_count INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX push_subscriptions_user_idx ON push_subscriptions(user_id);
CREATE INDEX push_subscriptions_ws_user_idx ON push_subscriptions(workspace_id, user_id);

CREATE TABLE push_project_preferences (
	workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE cascade,
	user_id TEXT NOT NULL REFERENCES users(id) ON DELETE cascade,
	project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE cascade,
	enabled INTEGER NOT NULL DEFAULT 1,
	updated_at INTEGER NOT NULL,
	PRIMARY KEY (workspace_id, user_id, project_id)
);

CREATE INDEX push_project_preferences_project_idx ON push_project_preferences(workspace_id, project_id);
CREATE INDEX push_project_preferences_user_idx ON push_project_preferences(workspace_id, user_id);

PRAGMA optimize;
