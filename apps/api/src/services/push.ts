import { drizzle, schema } from "@projektor/db";
import { and, asc, eq, sql } from "drizzle-orm";
import { rateLimiterFor } from "../lib/rate-limit-context";
import {
	deliverWebPush,
	normalizePushEndpoint,
	resolveWebPushConfig,
	validateSubscriptionKeys,
	type WebPushConfig,
	webPushEnvFor,
} from "../lib/web-push";
import {
	CheckPushSubscriptionSchema,
	PushProjectPreferenceSchema,
	RegisterPushSubscriptionSchema,
	RemovePushSubscriptionSchema,
	RevokePushSubscriptionsSchema,
} from "../schemas/push";
import { assertProjectAccess, projectAccessByUser, visibleProjectPredicate } from "./access";
import { ConflictError, ForbiddenError, ValidationError } from "./errors";
import { isUserReadingEvent } from "./realtime";
import { inChunks } from "./sql";
import type { ServiceCtx } from "./types";

// RFC #613: browser Web Push. Only an interactive human browser session may register or
// manage a device; agents can cause notifications (through the shared issue/comment
// services) but can never be a recipient or register a device.

export const MAX_PUSH_DEVICES_PER_USER = 8;
// Sized to keep one event's fan-out inside a free-plan Worker invocation's subrequest
// budget (presence + pushes + D1 + hub broadcast), and to bound runaway-agent noise.
export const MAX_PUSH_RECIPIENTS_PER_EVENT = 15;
export const MAX_PUSH_SUBSCRIPTIONS_PER_EVENT = 25;
export const MAX_PUSH_FAILURES = 5;
export const PUSH_COALESCE_WINDOW_SECS = 60;

const ISSUE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HUMAN_PUSH_REQUIRED =
	"Web Push notifications can only be changed from a signed-in browser session, not with an API token or connected app.";

function nowSeconds(): number {
	return Math.floor(Date.now() / 1000);
}

function fieldError(field: string, message: string): ValidationError {
	return new ValidationError({ formErrors: [], fieldErrors: { [field]: [message] } });
}

/** Push management is human-session-only; tokens, OAuth and the shared viewer are refused. */
function requireHumanSession(ctx: ServiceCtx): void {
	if (ctx.authKind !== "human" || ctx.auth?.method === "public") {
		throw new ForbiddenError(HUMAN_PUSH_REQUIRED);
	}
}

// ---------------------------------------------------------------------------
// Device subscriptions
// ---------------------------------------------------------------------------

export async function registerPushSubscription(
	ctx: ServiceCtx,
	input: unknown
): Promise<{ ok: true }> {
	requireHumanSession(ctx);
	const parsed = RegisterPushSubscriptionSchema.safeParse(input ?? {});
	if (!parsed.success) throw new ValidationError(parsed.error.flatten());
	const endpoint = normalizePushEndpoint(parsed.data.endpoint);
	if (!endpoint) throw fieldError("endpoint", "Unsupported push endpoint");
	const keys = await validateSubscriptionKeys(parsed.data.keys.p256dh, parsed.data.keys.auth);
	if (!keys.ok) throw fieldError(keys.field, keys.message);

	// One atomic D1 batch: first drop this user's expired devices, then conditionally
	// upsert the endpoint bound to the workspace/site this request is scoped to. The quota
	// guard is inside the INSERT ... SELECT, so two concurrent registrations cannot both
	// read "7 of 8" and leave 9 rows; the cap counts the user's devices across every site.
	// Renewing an endpoint this user already owns is always allowed (even at the cap) and
	// resets its delivery failure state; a same-user conflict rebinds it to the current
	// workspace. Another user's endpoint remains a conflict.
	//
	// D1 executes a batch as one atomic transaction on the single writer, so the cleanup
	// and the guarded upsert observe and commit together.
	const now = nowSeconds();
	const nowMs = Date.now();
	const results = await ctx.db.batch([
		ctx.db
			.prepare(
				`DELETE FROM push_subscriptions
				  WHERE user_id = ? AND expiration_time IS NOT NULL AND expiration_time <= ?`
			)
			.bind(ctx.userId, nowMs),
		ctx.db
			.prepare(
				`INSERT INTO push_subscriptions
				   (id, workspace_id, user_id, endpoint, p256dh, auth, expiration_time, created_at,
				    updated_at, failure_count)
				 SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, 0
				  WHERE (
				    (SELECT COUNT(*) FROM push_subscriptions WHERE user_id = ?) < ?
				    OR EXISTS (
				      SELECT 1 FROM push_subscriptions WHERE user_id = ? AND endpoint = ?
				    )
				  )
				 ON CONFLICT(endpoint) DO UPDATE SET
				   workspace_id = excluded.workspace_id,
				   p256dh = excluded.p256dh,
				   auth = excluded.auth,
				   expiration_time = excluded.expiration_time,
				   updated_at = excluded.updated_at,
				   failure_count = 0,
				   last_failure_at = NULL,
				   last_status_code = NULL
				 WHERE push_subscriptions.user_id = excluded.user_id
				 RETURNING user_id`
			)
			.bind(
				crypto.randomUUID(),
				ctx.workspaceId,
				ctx.userId,
				endpoint,
				keys.p256dh,
				keys.auth,
				parsed.data.expirationTime,
				now,
				now,
				ctx.userId,
				MAX_PUSH_DEVICES_PER_USER,
				ctx.userId,
				endpoint
			),
	]);
	const inserted = ((results[1]?.results ?? []) as Array<{ user_id: string }>).length > 0;
	if (inserted) return { ok: true };

	// No row came back: either the endpoint belongs to another user, or the caller is at
	// the eight-device cap. Distinguish only on this rare failure path.
	const existingOwner = await ctx.db
		.prepare("SELECT user_id FROM push_subscriptions WHERE endpoint = ? LIMIT 1")
		.bind(endpoint)
		.first<{ user_id: string }>();
	if (existingOwner && existingOwner.user_id !== ctx.userId) {
		throw new ConflictError("This push subscription is already registered to another user");
	}
	throw new ConflictError("Too many notification devices registered");
}

export async function removePushSubscription(
	ctx: ServiceCtx,
	input: unknown
): Promise<{ ok: true }> {
	requireHumanSession(ctx);
	const parsed = RemovePushSubscriptionSchema.safeParse(input ?? {});
	if (!parsed.success) throw new ValidationError(parsed.error.flatten());
	const raw = parsed.data.endpoint.trim();
	// Removal also cleans up an endpoint that is no longer in the allowlist (e.g. after
	// narrowing it) by matching the stored string exactly. Devices are registered per
	// workspace/site, so removal is scoped to the current workspace only.
	const endpoint = normalizePushEndpoint(raw) ?? raw;
	await ctx.db
		.prepare(
			"DELETE FROM push_subscriptions WHERE workspace_id = ? AND user_id = ? AND endpoint = ?"
		)
		.bind(ctx.workspaceId, ctx.userId, endpoint)
		.run();
	return { ok: true };
}

export async function checkPushSubscription(
	ctx: ServiceCtx,
	input: unknown
): Promise<{ owned: boolean; deliveryPaused: boolean }> {
	requireHumanSession(ctx);
	const parsed = CheckPushSubscriptionSchema.safeParse(input ?? {});
	if (!parsed.success) throw new ValidationError(parsed.error.flatten());
	const raw = parsed.data.endpoint.trim();
	const endpoint = normalizePushEndpoint(raw) ?? raw;
	// Ownership is workspace-scoped: the same browser can be registered on two sites, and
	// a check from one site must not report another site's device as owned.
	const row = await ctx.db
		.prepare(
			`SELECT failure_count FROM push_subscriptions
			  WHERE workspace_id = ? AND user_id = ? AND endpoint = ?
			  LIMIT 1`
		)
		.bind(ctx.workspaceId, ctx.userId, endpoint)
		.first<{ failure_count: number }>();
	if (!row) return { owned: false, deliveryPaused: false };
	// Mirrors the sender: after MAX_PUSH_FAILURES consecutive failures it skips this device
	// until the client re-registers the same endpoint (which resets failure_count).
	return { owned: true, deliveryPaused: row.failure_count >= MAX_PUSH_FAILURES };
}

/**
 * RFC #613 / finding 6: deployment-admin offboarding action. Deletes every browser push
 * subscription for one email across all workspaces in this deployment. Only an
 * interactive human session whose email is in ADMIN_EMAILS may call it; memberships,
 * API tokens, OAuth grants and project preferences are intentionally not touched. An
 * unknown email is a successful no-op, so repeated offboarding is safe. The response
 * never contains endpoints, keys, user ids or failure state.
 */
export async function revokePushSubscriptions(
	ctx: ServiceCtx,
	input: unknown
): Promise<{ ok: true; revokedDevices: number }> {
	requireHumanSession(ctx);
	if (!ctx.config?.deploymentAdmin) {
		throw new ForbiddenError("Only deployment admins (ADMIN_EMAILS) can revoke push notifications");
	}
	const parsed = RevokePushSubscriptionsSchema.safeParse(input ?? {});
	if (!parsed.success) throw new ValidationError(parsed.error.flatten());
	// users.email is unique by binary comparison, so the same address can exist in more
	// than one casing. Match every such user row (the documented D1 fallback deletes all
	// of them too) and chunk the device delete to stay under D1's bound-parameter limit.
	const users = await ctx.db
		.prepare("SELECT id FROM users WHERE lower(email) = lower(?)")
		.bind(parsed.data.email)
		.all<{ id: string }>();
	const userIds = (users.results ?? []).map((row) => row.id);
	let revokedDevices = 0;
	await inChunks(userIds, async (chunk) => {
		const placeholders = chunk.map(() => "?").join(", ");
		const result = await ctx.db
			.prepare(`DELETE FROM push_subscriptions WHERE user_id IN (${placeholders})`)
			.bind(...chunk)
			.run();
		revokedDevices += result.meta.changes ?? 0;
		return [];
	});
	return { ok: true, revokedDevices };
}

// ---------------------------------------------------------------------------
// Project preferences
// ---------------------------------------------------------------------------

export async function listPushPreferences(
	ctx: ServiceCtx
): Promise<{ projects: Array<{ id: string; key: string; name: string; enabled: boolean }> }> {
	requireHumanSession(ctx);
	const orm = drizzle(ctx.db, { schema });
	const rows = await orm
		.select({
			id: schema.projects.id,
			key: schema.projects.key,
			name: schema.projects.name,
			enabled: sql<number>`COALESCE(${schema.pushProjectPreferences.enabled}, 1)`,
		})
		.from(schema.projects)
		.leftJoin(
			schema.pushProjectPreferences,
			and(
				eq(schema.pushProjectPreferences.projectId, schema.projects.id),
				eq(schema.pushProjectPreferences.workspaceId, schema.projects.workspaceId),
				eq(schema.pushProjectPreferences.userId, ctx.userId)
			)
		)
		.where(
			and(
				eq(schema.projects.workspaceId, ctx.workspaceId),
				visibleProjectPredicate(ctx, schema.projects.id)
			)
		)
		.orderBy(asc(schema.projects.name), asc(schema.projects.key));
	return {
		projects: rows.map((row) => ({
			id: row.id,
			key: row.key,
			name: row.name,
			enabled: Number(row.enabled) === 1,
		})),
	};
}

export async function setPushPreference(
	ctx: ServiceCtx,
	projectId: string,
	input: unknown
): Promise<{ ok: true }> {
	requireHumanSession(ctx);
	const parsed = PushProjectPreferenceSchema.safeParse(input ?? {});
	if (!parsed.success) throw new ValidationError(parsed.error.flatten());
	// Read access is enough: the preference is personal and does not grant project access.
	// assertProjectAccess also confirms the project belongs to this workspace (admins bypass
	// groups, so requireProjectAccess alone would accept a foreign project id).
	await assertProjectAccess(ctx, projectId, "read", { notFoundMessage: "Project not found" });
	await ctx.db
		.prepare(
			`INSERT INTO push_project_preferences (workspace_id, user_id, project_id, enabled, updated_at)
			 VALUES (?, ?, ?, ?, ?)
			 ON CONFLICT(workspace_id, user_id, project_id) DO UPDATE SET
			   enabled = excluded.enabled,
			   updated_at = excluded.updated_at`
		)
		.bind(ctx.workspaceId, ctx.userId, projectId, parsed.data.enabled ? 1 : 0, nowSeconds())
		.run();
	return { ok: true };
}

// ---------------------------------------------------------------------------
// Event triggers (assignment / reply)
// ---------------------------------------------------------------------------

export type PushEventKind = "assignment" | "reply";

export interface IssueAssignmentEvent {
	projectId: string;
	issueId: string;
	assigneeIds: readonly string[];
}

export interface IssueReplyEvent {
	projectId: string;
	issueId: string;
	actorId?: string;
	/** Users receiving a different push for this mutation (newly added assignees). */
	excludeUserIds?: readonly string[];
}

/** Generic, content-free push payload: only a kind and an allowlisted same-origin route. */
export function buildPushPayload(kind: PushEventKind, issueId: string): string | null {
	if (kind !== "assignment" && kind !== "reply") return null;
	if (!ISSUE_UUID_RE.test(issueId)) return null;
	return JSON.stringify({ kind, path: `/issues/view?id=${issueId}` });
}

/**
 * Runs a push task off the request path (via ctx.waitUntil) when available, and fails
 * silently: a push delivery problem must never fail the issue/comment write that caused
 * it. Delivery is best-effort; the visible state is always re-read from REST.
 */
async function runPushTask(
	ctx: ServiceCtx,
	kind: PushEventKind,
	task: (config: WebPushConfig) => Promise<void>
): Promise<void> {
	const promise = (async () => {
		const config = await resolveWebPushConfig(webPushEnvFor(ctx));
		if (!config) return;
		await task(config);
	})().catch((err) => {
		// Never log endpoints, keys or payloads — only the failure kind.
		console.error("[push] delivery failed", {
			kind,
			err: err instanceof Error ? err.name : "unknown",
		});
	});
	if (ctx.waitUntil) {
		ctx.waitUntil(promise);
		return;
	}
	await promise;
}

/**
 * Assignment notification for newly added assignees. Callers pass only the people who
 * did not already have the issue; the actor is always excluded, and access/preferences
 * are re-checked here at send time.
 */
export async function notifyIssueAssignment(
	ctx: ServiceCtx,
	event: IssueAssignmentEvent
): Promise<void> {
	const candidates = [...new Set(event.assigneeIds)].filter((id) => id && id !== ctx.userId);
	if (candidates.length === 0) return;
	await runPushTask(ctx, "assignment", (config) =>
		deliverEvent(ctx, config, {
			kind: "assignment",
			projectId: event.projectId,
			issueId: event.issueId,
			actorId: ctx.userId,
			candidateUserIds: candidates,
		})
	);
}

/**
 * Reply notification for the issue's participants (creator, current assignees and anyone
 * who has commented before), excluding the comment's author.
 */
export async function notifyIssueReply(ctx: ServiceCtx, event: IssueReplyEvent): Promise<void> {
	const actorId = event.actorId ?? ctx.userId;
	await runPushTask(ctx, "reply", async (config) => {
		const candidates = await loadIssueParticipants(ctx, event);
		await deliverEvent(ctx, config, {
			kind: "reply",
			projectId: event.projectId,
			issueId: event.issueId,
			actorId,
			candidateUserIds: candidates,
			excludeUserIds: event.excludeUserIds,
		});
	});
}

async function loadIssueParticipants(ctx: ServiceCtx, event: IssueReplyEvent): Promise<string[]> {
	const { results } = await ctx.db
		.prepare(
			`SELECT user_id FROM (
			   SELECT created_by_id AS user_id FROM issues
			    WHERE id = ?1 AND workspace_id = ?2 AND project_id = ?3
			   UNION
			   SELECT ia.user_id AS user_id FROM issue_assignees ia
			     JOIN issues i ON i.id = ia.issue_id
			    WHERE ia.issue_id = ?1 AND ia.workspace_id = ?2
			      AND i.workspace_id = ?2 AND i.project_id = ?3
			   UNION
			   SELECT c.author_id AS user_id FROM issue_comments c
			     JOIN issues i ON i.id = c.issue_id
			    WHERE c.issue_id = ?1 AND i.workspace_id = ?2 AND i.project_id = ?3
			 )`
		)
		.bind(event.issueId, ctx.workspaceId, event.projectId)
		.all<{ user_id: string }>();
	return (results ?? []).map((row) => row.user_id);
}

interface DeliveryEvent {
	kind: PushEventKind;
	projectId: string;
	issueId: string;
	actorId: string;
	candidateUserIds: readonly string[];
	excludeUserIds?: readonly string[];
}

interface SubscriptionRow {
	id: string;
	user_id: string;
	endpoint: string;
	p256dh: string;
	auth: string;
	expiration_time: number | null;
	failure_count: number;
	created_at: number;
}

/**
 * RFC #613: coalesce repeated notifications for the same recipient + issue inside a short
 * fixed window using the existing RATE_LIMITER Durable Object counters (in-memory, no new
 * storage and no D1 write). The key is user+issue, not kind, so an assignment and a reply
 * for the same issue collapse. Called only for recipients that have a deliverable device
 * and are not muted or presence-suppressed. Fails open when the limiter is absent/errors.
 */
async function claimPushCoalesce(
	ctx: ServiceCtx,
	userId: string,
	issueId: string
): Promise<boolean> {
	const bump = rateLimiterFor(ctx);
	if (!bump) return true;
	try {
		const count = await bump(`push-coalesce:${userId}:${issueId}`, PUSH_COALESCE_WINDOW_SECS);
		// A missing RATE_LIMITER binding reports 0 (fail open), so <= 1 sends.
		return count <= 1;
	} catch {
		return true;
	}
}

/**
 * Fair allocation under the per-event subscription cap: one device per selected recipient
 * in the first round, then second devices, etc. Every selected recipient gets at least one
 * device when capacity allows, so an early recipient with many devices cannot starve later
 * recipients.
 */
function allocateRoundRobin(
	devicesByRecipient: ReadonlyArray<readonly SubscriptionRow[]>
): SubscriptionRow[] {
	const sendable: SubscriptionRow[] = [];
	for (let round = 0; sendable.length < MAX_PUSH_SUBSCRIPTIONS_PER_EVENT; round++) {
		let added = false;
		for (const devices of devicesByRecipient) {
			const device = devices[round];
			if (!device) continue;
			sendable.push(device);
			added = true;
			if (sendable.length >= MAX_PUSH_SUBSCRIPTIONS_PER_EVENT) break;
		}
		if (!added) break;
	}
	return sendable;
}

async function deliverEvent(
	ctx: ServiceCtx,
	config: WebPushConfig,
	event: DeliveryEvent
): Promise<void> {
	const payload = buildPushPayload(event.kind, event.issueId);
	if (!payload) return;
	const excluded = new Set<string>([event.actorId, ...(event.excludeUserIds ?? [])]);
	const candidates = [...new Set(event.candidateUserIds)]
		.filter((id) => id && !excluded.has(id))
		.sort();
	if (candidates.length === 0) return;

	// Access is checked at send time: membership + current visibility of the project.
	const access = await projectAccessByUser(
		{ db: ctx.db, workspaceId: ctx.workspaceId },
		candidates
	);
	const visible = candidates.filter((id) => access.get(id)?.projectIds.includes(event.projectId));
	if (visible.length === 0) return;

	const muted = await loadDisabledRecipients(ctx, event.projectId, visible);
	const unmuted = visible.filter((id) => !muted.has(id));
	if (unmuted.length === 0) return;

	// Load deliverable devices for every unmuted candidate BEFORE applying the recipient
	// cap, so recipients without a device (or with only expired/retired rows) cannot take a
	// slot from a later recipient who can actually be notified.
	const subscriptions = await loadSubscriptions(ctx, unmuted);
	const nowMs = Date.now();
	const now = Math.floor(nowMs / 1000);
	const expiredIds: string[] = [];
	const byRecipient = new Map<string, SubscriptionRow[]>();
	for (const subscription of subscriptions) {
		if (subscription.expiration_time !== null && subscription.expiration_time <= nowMs) {
			expiredIds.push(subscription.id);
			continue;
		}
		if (subscription.failure_count >= MAX_PUSH_FAILURES) continue;
		const list = byRecipient.get(subscription.user_id) ?? [];
		list.push(subscription);
		byRecipient.set(subscription.user_id, list);
	}
	const eligible = unmuted.filter((id) => (byRecipient.get(id)?.length ?? 0) > 0);
	const selected = eligible.slice(0, MAX_PUSH_RECIPIENTS_PER_EVENT);
	if (selected.length === 0) {
		await applyDeliveryOutcomes(ctx, {
			retiredIds: expiredIds,
			failures: [],
			recoveries: [],
			now,
		});
		return;
	}

	// Presence is a best-effort hint only, asked only for recipients selected for delivery;
	// isUserReadingEvent fails open (false) on any hub error or when WORKSPACE_HUB is
	// absent, so delivery continues.
	const presence = await Promise.all(
		selected.map(async (userId) => ({
			userId,
			reading: await isUserReadingEvent(ctx, { userId, issueId: event.issueId }),
		}))
	);
	const suppressed = new Set(presence.filter((p) => p.reading).map((p) => p.userId));
	// Coalescing is claimed only for device-eligible recipients that survived mute and
	// presence suppression; the round-robin allocation then runs over the claimed set.
	const claimed: string[] = [];
	for (const userId of selected) {
		if (suppressed.has(userId)) continue;
		if (await claimPushCoalesce(ctx, userId, event.issueId)) claimed.push(userId);
	}
	const sendable = allocateRoundRobin(claimed.map((userId) => byRecipient.get(userId) ?? []));

	const outcomes = await Promise.all(
		sendable.map(async (subscription) => {
			const result = await deliverWebPush({
				subscription: {
					endpoint: subscription.endpoint,
					p256dh: subscription.p256dh,
					auth: subscription.auth,
				},
				payload,
				config,
			});
			return { subscription, result };
		})
	);

	const retiredIds = [...expiredIds];
	const failures: Array<{ id: string; status: number | null }> = [];
	const recoveries: string[] = [];
	for (const { subscription, result } of outcomes) {
		if (result.retired) {
			retiredIds.push(subscription.id);
			continue;
		}
		if (result.ok) {
			// No D1 write for a healthy send (RFC #613 cost constraint). Only a recovery
			// from a previously recorded failure updates the row.
			if (subscription.failure_count > 0) recoveries.push(subscription.id);
			continue;
		}
		failures.push({ id: subscription.id, status: result.status });
	}
	await applyDeliveryOutcomes(ctx, { retiredIds, failures, recoveries, now });
}

async function loadDisabledRecipients(
	ctx: ServiceCtx,
	projectId: string,
	userIds: readonly string[]
): Promise<Set<string>> {
	const rows = await inChunks(userIds, async (chunk) => {
		const placeholders = chunk.map(() => "?").join(", ");
		const { results } = await ctx.db
			.prepare(
				`SELECT user_id FROM push_project_preferences
				  WHERE workspace_id = ? AND project_id = ? AND enabled = 0
				    AND user_id IN (${placeholders})`
			)
			.bind(ctx.workspaceId, projectId, ...chunk)
			.all<{ user_id: string }>();
		return results ?? [];
	});
	return new Set(rows.map((row) => row.user_id));
}

async function loadSubscriptions(
	ctx: ServiceCtx,
	userIds: readonly string[]
): Promise<SubscriptionRow[]> {
	const rows = await inChunks(userIds, async (chunk) => {
		const placeholders = chunk.map(() => "?").join(", ");
		const { results } = await ctx.db
			.prepare(
				`SELECT id, user_id, endpoint, p256dh, auth, expiration_time, failure_count,
				        created_at
				   FROM push_subscriptions
				  WHERE workspace_id = ? AND user_id IN (${placeholders})
				  ORDER BY created_at, id`
			)
			.bind(ctx.workspaceId, ...chunk)
			.all<SubscriptionRow>();
		return results ?? [];
	});
	// Devices are bound to the workspace/site they were registered on: an event in workspace
	// A must never select a device registered on site B, even for a user who belongs to both.
	return rows.sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id));
}

async function applyDeliveryOutcomes(
	ctx: ServiceCtx,
	input: Readonly<{
		retiredIds: readonly string[];
		failures: ReadonlyArray<{ id: string; status: number | null }>;
		recoveries: readonly string[];
		now: number;
	}>
): Promise<void> {
	const statements: D1PreparedStatement[] = [];
	for (const id of new Set(input.retiredIds)) {
		statements.push(ctx.db.prepare("DELETE FROM push_subscriptions WHERE id = ?").bind(id));
	}
	for (const failure of input.failures) {
		statements.push(
			ctx.db
				.prepare(
					`UPDATE push_subscriptions
					    SET failure_count = failure_count + 1, last_failure_at = ?, last_status_code = ?
					  WHERE id = ?`
				)
				.bind(input.now, failure.status, failure.id)
		);
	}
	for (const id of new Set(input.recoveries)) {
		statements.push(
			ctx.db
				.prepare(
					`UPDATE push_subscriptions
					    SET failure_count = 0, last_success_at = ?, last_status_code = NULL
					  WHERE id = ?`
				)
				.bind(input.now, id)
		);
	}
	if (statements.length > 0) await ctx.db.batch(statements);
}
