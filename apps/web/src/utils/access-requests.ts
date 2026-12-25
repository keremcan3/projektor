import { type MessageKey, messageRef, t, type UiError } from "../i18n";
import { formatDateTime } from "../lib/date";
import { ApiError } from "./api-client";

export type AccessRequestRole = "viewer" | "member" | "admin" | "owner";

export const ACCESS_REQUEST_ROLES: readonly AccessRequestRole[] = [
	"viewer",
	"member",
	"admin",
	"owner",
];

export const ACCESS_REQUEST_ROLE_LABELS: Record<AccessRequestRole, string> = {
	viewer: "Viewer",
	member: "Member",
	admin: "Admin",
	owner: "Owner",
};

const ACCESS_REQUEST_ROLE_LABEL_KEYS: Record<AccessRequestRole, MessageKey> = {
	viewer: "common.roleViewer",
	member: "common.roleMember",
	admin: "common.roleAdmin",
	owner: "common.roleOwner",
};

export interface AccessRequestRow {
	id: string;
	workspaceId?: string;
	userId?: string;
	email: string;
	name: string | null;
	avatarUrl?: string | null;
	status?: string;
	message: string | null;
	createdAt: number;
	reviewedBy?: string | null;
	reviewedAt?: number | null;
	assignedRole?: AccessRequestRole | null;
	previouslyRemovedAt?: number | null;
}

export interface AccessRequestPage {
	items: AccessRequestRow[];
	nextCursor: string | null;
}

export interface AccessRequestCountResponse {
	count: number;
}

export interface RequestAccessResponse {
	id: string;
	workspaceId: string;
	workspaceSlug: string;
	userId: string;
	status: "pending";
	message: string | null;
	createdAt: number;
}

export const ACCESS_REQUESTS_CHANGED_EVENT = "projektor:access-requests-changed";
export const ACCESS_REQUESTS_PAGE_SIZE = 100;

export function listAccessRequestsPath(workspaceSlug: string, cursor?: string | null): string {
	const params = new URLSearchParams({
		status: "pending",
		limit: String(ACCESS_REQUESTS_PAGE_SIZE),
	});
	if (cursor) params.set("cursor", cursor);
	return `/api/workspaces/${encodeURIComponent(workspaceSlug)}/access-requests?${params.toString()}`;
}

export function accessRequestCountPath(workspaceSlug: string): string {
	return `/api/workspaces/${encodeURIComponent(workspaceSlug)}/access-requests/count`;
}

export function announceAccessRequestsChanged(): void {
	if (typeof window !== "undefined") {
		window.dispatchEvent(new Event(ACCESS_REQUESTS_CHANGED_EVENT));
	}
}

export function requestDisplayName(request: Pick<AccessRequestRow, "name" | "email">): string {
	return request.name?.trim() || request.email;
}

export function accessRequestRoleLabel(role: string): string {
	const key =
		role in ACCESS_REQUEST_ROLE_LABEL_KEYS
			? ACCESS_REQUEST_ROLE_LABEL_KEYS[role as AccessRequestRole]
			: null;
	return key ? t(key) : role;
}

export function isAlreadyPendingError(error: unknown): boolean {
	return error instanceof ApiError && error.status === 409 && /already pending/i.test(error.detail);
}

function retryAtFrom(error: ApiError): number | null {
	const value = error.details?.retryAt;
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function describeRequesterError(error: unknown, workspaceSlug: string): UiError {
	if (!(error instanceof ApiError)) {
		return error instanceof Error ? error.message : messageRef("common.requestAccessFailed");
	}
	if (error.status === 404) {
		return messageRef("common.workspaceNotFound", { workspace: workspaceSlug });
	}
	if (error.status === 403) {
		return messageRef("common.requestAccessForbidden");
	}
	if (error.status === 409) {
		const retryAt = retryAtFrom(error);
		if (retryAt) {
			return messageRef("common.requestCooldown", { date: formatDateTime(retryAt) });
		}
		if (/already pending/i.test(error.detail)) {
			return messageRef("common.requestAlreadyPending");
		}
		if (/already a member/i.test(error.detail)) {
			return messageRef("common.requestAlreadyMember");
		}
		return error.detail || messageRef("common.requestConflict");
	}
	return error.detail || messageRef("common.requestAccessWithStatus", { status: error.status });
}

export function describeOwnerError(error: unknown): UiError {
	if (!(error instanceof ApiError)) {
		return error instanceof Error ? error.message : messageRef("common.actionFailed");
	}
	if (error.status === 403) return messageRef("common.ownerReviewForbidden");
	if (error.status === 404) return messageRef("common.accessRequestNotFound");
	return error.detail || messageRef("common.actionFailedWithStatus", { status: error.status });
}
