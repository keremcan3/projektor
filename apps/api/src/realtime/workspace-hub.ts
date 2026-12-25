import type { Env, RealtimeEvent, Role } from "@projektor/types";
import { projectAccessByUser } from "../services/access";
import { inChunks } from "../services/sql";

export interface SubscriptionFilters {
	projects?: string[];
	eventTypes?: string[];
}

export interface SocketAttachment {
	userId: string;
	workspaceId: string;
	role?: Role;
	visibleProjectIds: string[];
	subscribedAt: number;
	snapshotAt: number;
	filters?: SubscriptionFilters;
	// RFC #613: the issue this tab is actively reading, and when it said so. Only a hint
	// for Web Push suppression — never access control. Stale values lapse after the TTL.
	focusIssueId?: string | null;
	focusAt?: number | null;
	// The API token that opened the socket; null for a browser session. Absent on sockets
	// attached before this was recorded, whose credential is therefore unknown.
	credential?: { tokenId: string; expiresAt: number | null } | null;
	// MCP resource-subscription bridges are bounded like browser sockets, but separately,
	// so a subscription client cannot starve the workspace's browser realtime channel.
	client?: "mcp";
}

interface Identity {
	userId: string;
	workspaceId: string;
	tokenId: string | null;
}

const INTERNAL_USER_ID_HEADER = "X-Internal-User-Id";
const INTERNAL_WORKSPACE_ID_HEADER = "X-Internal-Workspace-Id";
const INTERNAL_TOKEN_ID_HEADER = "X-Internal-Token-Id";

// How long a visibility/role snapshot is trusted on a hibernated socket before
// it is refreshed from D1. Bounds stale access after admin demotion or removal.
const SNAPSHOT_TTL_SECONDS = 300;

// One credential may hold at most this many MCP subscription bridges per workspace.
// The hub is the only shared place that knows how many are open; the Worker-side SSE
// handler opens exactly one bridge per listen stream.
export const MAX_MCP_SUBSCRIPTIONS_PER_CREDENTIAL = 50;

// RFC #613: a focus report is only trusted for this long. Focus is event-driven (focus,
// blur, visibility, navigation), not a heartbeat, so a tab that crashes leaves a hint
// that expires instead of suppressing notifications forever.
const FOCUS_TTL_SECONDS = 600;

// Abuse bounds for the optional hub. A browser holds one socket per tab; these caps
// keep a single account or workspace from opening unbounded connections.
const MAX_SOCKETS_PER_USER = 20;
const MAX_SOCKETS_PER_WORKSPACE = 200;

const ISSUE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

function isWorkspaceAdmin(role: Role | undefined): boolean {
	return role === "owner" || role === "admin";
}

// Closes a socket that may no longer receive anything, without a D1 read.
function closeIfEnded(ws: WebSocket, { credential }: SocketAttachment): boolean {
	if (credential === undefined) {
		ws.close(1012, "Reconnect required");
		return true;
	}
	if (credential?.expiresAt && credential.expiresAt < Date.now() / 1000) {
		ws.close(1008, "Credential expired");
		return true;
	}
	return false;
}

export class WorkspaceHub {
	ctx: DurableObjectState;
	env: Env;
	private queue: Promise<unknown> = Promise.resolve();

	constructor(ctx: DurableObjectState, env: Env) {
		this.ctx = ctx;
		this.env = env;
	}

	// D1 awaits let the object interleave events. Running one task at a time means a slow
	// read can never overwrite a later subscribe or restore access revoked after it.
	private serialize<T>(task: () => Promise<T>): Promise<T> {
		const result = this.queue.then(task);
		this.queue = result.catch(() => {});
		return result;
	}

	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		if (url.pathname === "/broadcast" && request.method === "POST") {
			try {
				const event = (await request.json()) as RealtimeEvent;
				const result = await this.broadcast(event);
				return jsonResponse(result);
			} catch {
				return jsonResponse({ error: "Invalid broadcast payload" }, 400);
			}
		}

		// Only services hold the stub: the public realtime routes forward a GET on /api/….
		if (url.pathname === "/revalidate" && request.method === "POST") {
			await this.serialize(() => this.revalidate());
			return new Response(null, { status: 204 });
		}

		// RFC #613: internal focus query for the push sender. Never reachable through the
		// public realtime route (which forwards GET upgrades only).
		if (url.pathname === "/presence" && request.method === "POST") {
			try {
				const payload = (await request.json()) as { userId?: unknown; issueId?: unknown };
				if (
					typeof payload.userId !== "string" ||
					payload.userId.length === 0 ||
					typeof payload.issueId !== "string" ||
					payload.issueId.length === 0
				) {
					return jsonResponse({ error: "Invalid presence payload" }, 400);
				}
				return jsonResponse(this.presence(payload.userId, payload.issueId));
			} catch {
				return jsonResponse({ error: "Invalid presence payload" }, 400);
			}
		}

		const upgradeHeader = request.headers.get("Upgrade");
		if (upgradeHeader !== "websocket") {
			return new Response("Expected Upgrade: websocket", { status: 426 });
		}

		const identity = this.resolveIdentity(request);
		if (!identity) {
			return new Response("Unauthorized", { status: 401 });
		}

		// The MCP subscription bridge uses its own path so browser sockets cannot opt into
		// (or be counted as) MCP subscriptions by spoofing a forwarded header.
		const source = url.pathname === "/mcp-subscribe" ? "mcp" : "realtime";
		return this.serialize(() => this.accept(identity, source));
	}

	// The tokens among these that still exist, with their expiry. A revoked token has no row.
	private async liveTokens(tokenIds: string[]): Promise<Map<string, number | null>> {
		const rows = await inChunks([...new Set(tokenIds)], async (chunk) => {
			const { results } = await this.env.DB.prepare(
				`SELECT id, expires_at FROM api_tokens WHERE id IN (${chunk.map(() => "?").join(", ")})`
			)
				.bind(...chunk)
				.all<{ id: string; expires_at: number | null }>();
			return results;
		});
		return new Map(rows.map((row) => [row.id, row.expires_at]));
	}

	private mcpSocketCount(identity: Identity): number {
		let count = 0;
		for (const ws of this.ctx.getWebSockets()) {
			const attachment = ws.deserializeAttachment() as SocketAttachment | null;
			if (!attachment) continue;
			if (attachment.client !== "mcp") continue;
			if (attachment.userId !== identity.userId) continue;
			const tokenId = attachment.credential?.tokenId ?? null;
			if (tokenId === identity.tokenId) count++;
		}
		return count;
	}

	private async accept(identity: Identity, source: "realtime" | "mcp"): Promise<Response> {
		// The role the Worker saw may have been revoked while this upgrade was queued.
		const access = (
			await projectAccessByUser({ db: this.env.DB, workspaceId: identity.workspaceId }, [
				identity.userId,
			])
		).get(identity.userId);
		if (!access) return new Response("Forbidden", { status: 403 });

		let credential: SocketAttachment["credential"] = null;
		if (identity.tokenId) {
			const live = await this.liveTokens([identity.tokenId]);
			const expiresAt = live.get(identity.tokenId);
			if (expiresAt === undefined) return new Response("Forbidden", { status: 403 });
			credential = { tokenId: identity.tokenId, expiresAt };
		}
		if (source === "mcp" && this.mcpSocketCount(identity) >= MAX_MCP_SUBSCRIPTIONS_PER_CREDENTIAL) {
			return new Response("Too many active subscriptions", { status: 429 });
		}

		const existing = this.ctx.getWebSockets();
		if (source !== "mcp") {
			// Browser realtime sockets have their own limits. MCP subscription bridges
			// are counted separately and are bounded per credential above, so they must
			// not count against the browser caps (or be starved by them).
			let userSockets = 0;
			let workspaceSockets = 0;
			for (const socket of existing) {
				const attachment = socket.deserializeAttachment() as SocketAttachment | null;
				if (attachment?.client === "mcp") continue;
				workspaceSockets++;
				if (attachment?.userId === identity.userId) userSockets++;
			}
			if (
				userSockets >= MAX_SOCKETS_PER_USER ||
				workspaceSockets >= MAX_SOCKETS_PER_WORKSPACE
			) {
				return new Response("Too many realtime connections", { status: 429 });
			}
		}

		const pair = new WebSocketPair();
		const [client, server] = Object.values(pair);

		this.ctx.acceptWebSocket(server);

		const now = Math.floor(Date.now() / 1000);
		const initialAttachment: SocketAttachment = {
			userId: identity.userId,
			workspaceId: identity.workspaceId,
			role: access.role,
			visibleProjectIds: access.projectIds,
			subscribedAt: now,
			snapshotAt: now,
			focusIssueId: null,
			focusAt: null,
			credential,
			...(source === "mcp" ? { client: "mcp" as const } : {}),
		};
		server.serializeAttachment(initialAttachment);

		return new Response(null, {
			status: 101,
			webSocket: client,
		});
	}

	private resolveIdentity(request: Request): Identity | null {
		const userId = request.headers.get(INTERNAL_USER_ID_HEADER);
		const workspaceId = request.headers.get(INTERNAL_WORKSPACE_ID_HEADER);
		if (!userId || !workspaceId) return null;
		return { userId, workspaceId, tokenId: request.headers.get(INTERNAL_TOKEN_ID_HEADER) };
	}

	// Re-reads access once per user for the given sockets. Throws without touching any
	// socket if D1 does, so their snapshots stay stale and nothing is delivered to them.
	private async refresh(sockets: WebSocket[]): Promise<void> {
		const held = sockets.flatMap((ws) => {
			const attachment = ws.deserializeAttachment() as SocketAttachment | null;
			return attachment ? [{ ws, attachment }] : [];
		});
		if (held.length === 0) return;

		const access = await projectAccessByUser(
			{ db: this.env.DB, workspaceId: held[0].attachment.workspaceId },
			held.map(({ attachment }) => attachment.userId)
		);
		const tokens = await this.liveTokens(
			held.flatMap(({ attachment }) => attachment.credential?.tokenId ?? [])
		);
		const snapshotAt = Math.floor(Date.now() / 1000);

		for (const { ws, attachment } of held) {
			const revoked = attachment.credential && !tokens.has(attachment.credential.tokenId);
			const current = revoked ? undefined : access.get(attachment.userId);
			const visible = new Set(current?.projectIds);
			const filters = attachment.filters;
			try {
				ws.serializeAttachment({
					...attachment,
					role: current?.role,
					visibleProjectIds: [...visible],
					snapshotAt,
					filters: filters?.projects
						? { ...filters, projects: filters.projects.filter((id) => visible.has(id)) }
						: filters,
				});
				if (!current) ws.close(1008, "Access revoked");
			} catch (err) {
				// An attachment over the size limit throws; it must not stop the other sockets.
				console.error("[realtime] could not update a socket; closing it", err);
				try {
					ws.close(current ? 1011 : 1008, "Access refresh failed");
				} catch {
					// Already closing
				}
			}
		}
	}

	private async revalidate(): Promise<void> {
		const sockets = this.ctx.getWebSockets();
		// Mark stale first: if the read fails, broadcast must not trust the old snapshot.
		for (const ws of sockets) {
			const attachment = ws.deserializeAttachment() as SocketAttachment | null;
			if (attachment) ws.serializeAttachment({ ...attachment, snapshotAt: 0 });
		}
		await this.refresh(sockets);
	}

	private isSnapshotStale(attachment: SocketAttachment): boolean {
		return Math.floor(Date.now() / 1000) - attachment.snapshotAt > SNAPSHOT_TTL_SECONDS;
	}

	private readingIssue(attachment: SocketAttachment, issueId: string): boolean {
		if (attachment.focusIssueId !== issueId) return false;
		const focusAt = attachment.focusAt ?? 0;
		if (focusAt <= 0) return false;
		return Math.floor(Date.now() / 1000) - focusAt <= FOCUS_TTL_SECONDS;
	}

	/** RFC #613: is any of this user's sockets in this workspace focused on the issue? */
	private presence(userId: string, issueId: string): { reading: boolean } {
		for (const socket of this.ctx.getWebSockets()) {
			try {
				const attachment = socket.deserializeAttachment() as SocketAttachment | null;
				if (!attachment || attachment.userId !== userId) continue;
				if (this.readingIssue(attachment, issueId)) return { reading: true };
			} catch {
				// A socket whose attachment cannot be read cannot be reading the issue.
			}
		}
		return { reading: false };
	}

	private clearFocus(ws: WebSocket): void {
		try {
			const attachment = ws.deserializeAttachment() as SocketAttachment | null;
			if (attachment && (attachment.focusIssueId || attachment.focusAt)) {
				ws.serializeAttachment({ ...attachment, focusIssueId: null, focusAt: null });
			}
		} catch {
			// Socket already closed or attachment unreadable.
		}
	}

	webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
		return this.serialize(() => this.handleMessage(ws, message));
	}

	private async handleMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
		if (typeof message !== "string") return;

		try {
			const data = JSON.parse(message) as {
				action?: string;
				projects?: unknown[];
				eventTypes?: unknown[];
				issueId?: unknown;
			};

			let attachment = ws.deserializeAttachment() as SocketAttachment | null;
			if (!attachment || closeIfEnded(ws, attachment)) return;

			if (this.isSnapshotStale(attachment)) {
				await this.refresh([ws]);
				attachment = ws.deserializeAttachment() as SocketAttachment;
				if (!attachment.role) return;
			}

			if (data.action === "ping") {
				ws.send(JSON.stringify({ type: "pong", timestamp: Math.floor(Date.now() / 1000) }));
				return;
			}

			if (data.action === "subscribe") {
				const allowedProjects = new Set(attachment.visibleProjectIds);
				const requestedProjects = Array.isArray(data.projects)
					? data.projects.filter((id): id is string => typeof id === "string")
					: [];
				// Intersect the client-supplied list with the server-side visible set. No list
				// means no filter: broadcast checks visibility itself.
				const effectiveProjects =
					requestedProjects.length > 0
						? requestedProjects.filter((id) => allowedProjects.has(id))
						: undefined;

				const filters: SubscriptionFilters = {
					projects: effectiveProjects,
					eventTypes: Array.isArray(data.eventTypes)
						? data.eventTypes.filter((t): t is string => typeof t === "string")
						: undefined,
				};

				ws.serializeAttachment({
					...attachment,
					filters,
				});

				ws.send(
					JSON.stringify({
						type: "subscribed",
						filters,
						timestamp: Math.floor(Date.now() / 1000),
					})
				);
				return;
			}

			if (data.action === "focus") {
				// Only a well-formed issue id is stored; focus is a hint, not a permission.
				if (typeof data.issueId !== "string" || !ISSUE_ID_RE.test(data.issueId)) return;
				ws.serializeAttachment({
					...attachment,
					focusIssueId: data.issueId,
					focusAt: Math.floor(Date.now() / 1000),
				});
				return;
			}

			if (data.action === "unfocus") {
				if (attachment.focusIssueId || attachment.focusAt) {
					ws.serializeAttachment({ ...attachment, focusIssueId: null, focusAt: null });
				}
			}
		} catch {
			// Ignore malformed client JSON
		}
	}

	async webSocketClose(
		ws: WebSocket,
		code: number,
		_reason: string,
		_wasClean: boolean
	): Promise<void> {
		this.clearFocus(ws);
		// The runtime reports abnormal closures (client disconnect, transport reset) as
		// 1006; 1005/1015 are also reserved and rejected by WebSocket.close(). Passing them
		// through throws an unhandled rejection, so normalize them to a normal closure and
		// ignore the already-closed case.
		const closeCode = code === 1005 || code === 1006 || code === 1015 ? 1000 : code;
		try {
			ws.close(closeCode, "Closed");
		} catch {
			// Socket was already closed by the runtime.
		}
	}

	async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
		this.clearFocus(ws);
		ws.close(1011, "Internal error");
	}

	broadcast(event: RealtimeEvent): Promise<{ recipientCount: number }> {
		return this.serialize(() => this.deliver(event));
	}

	private async deliver(event: RealtimeEvent): Promise<{ recipientCount: number }> {
		const sockets = this.ctx.getWebSockets();
		const stale = sockets.filter((ws) => {
			const attachment = ws.deserializeAttachment() as SocketAttachment | null;
			return attachment !== null && this.isSnapshotStale(attachment);
		});
		try {
			await this.refresh(stale);
		} catch (err) {
			console.error("[realtime] access refresh failed; withholding from stale sockets", err);
		}
		let recipientCount = 0;
		const payload = JSON.stringify(event);

		for (const ws of sockets) {
			try {
				const attachment = ws.deserializeAttachment() as SocketAttachment | null;
				if (!attachment || closeIfEnded(ws, attachment)) continue;
				if (this.isSnapshotStale(attachment)) continue;

				// Server-side project visibility check: non-admins must receive only
				// events scoped to a project they can see. Missing projectId is treated
				// as "deny" for non-admins (fail-closed).
				if (!isWorkspaceAdmin(attachment.role)) {
					if (!event.projectId) continue;
					const visible = new Set(attachment.visibleProjectIds);
					if (!visible.has(event.projectId)) {
						continue;
					}
				}

				const filters = attachment.filters;

				// Apply the client-requested project filter. An empty list matches no project:
				// it is what's left when every requested project is out of reach.
				if (filters?.projects && event.projectId) {
					if (!filters.projects.includes(event.projectId)) {
						continue;
					}
				}

				if (filters?.eventTypes && filters.eventTypes.length > 0) {
					const matched = filters.eventTypes.some((pattern) => {
						if (pattern.endsWith(".*")) {
							const prefix = pattern.slice(0, -2);
							return event.type.startsWith(`${prefix}.`) || event.type === prefix;
						}
						return pattern === event.type;
					});
					if (!matched) {
						continue;
					}
				}

				ws.send(payload);
				recipientCount++;
			} catch {
				// Socket closed or failed to send
			}
		}

		return { recipientCount };
	}
}
