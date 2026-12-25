// Shared Web Push helpers.
//
// This module is deliberately dependency-free (no api-client, no brand helper, no DOM
// bootstrap) so the same code runs in the page (settings island, account menu) and in
// the service worker bundle. API calls belong to the callers that have a session and
// go through utils/api-client.

export const PUSH_NOTIFICATION_TITLE = "New activity";

// Tags are metadata, never shown in the notification. Sharing one tag per issue makes a
// repeated push replace the existing notification instead of stacking on the lock screen.
export const PUSH_NOTIFICATION_TAG_PREFIX = "projektor-issue:";

export const PUSH_NOTIFICATION_BODIES = {
	assignment: "You have a new assignment",
	reply: "You have a new reply",
} as const;

export type PushKind = keyof typeof PUSH_NOTIFICATION_BODIES;

export interface PushPayload {
	kind: PushKind;
	path: string;
}

/** API paths from the #613 contract (START.md). */
export const PUSH_SUBSCRIPTIONS_PATH = "/api/push/subscriptions";
export const PUSH_SUBSCRIPTIONS_REMOVE_PATH = "/api/push/subscriptions/remove";
export const PUSH_SUBSCRIPTIONS_CHECK_PATH = "/api/push/subscriptions/check";
export const PUSH_PREFERENCES_PATH = "/api/push/preferences";

export function pushProjectPreferencePath(projectId: string): string {
	return `${PUSH_PREFERENCES_PATH}/${encodeURIComponent(projectId)}`;
}

// The server only sends { kind, path }: an allowlisted same-origin issue route and a
// fixed category. Anything else is dropped without showing a notification.
const MAX_PUSH_PAYLOAD_CHARS = 512;
const ISSUE_PATH_PATTERN =
	/^\/issues\/view\?id=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

export function issueIdFromPushPath(path: string): string | null {
	return ISSUE_PATH_PATTERN.exec(path)?.[1] ?? null;
}

function isPushKind(value: unknown): value is PushKind {
	return value === "assignment" || value === "reply";
}

export function isAllowedPushPath(value: unknown, origin?: string): value is string {
	if (typeof value !== "string" || !ISSUE_PATH_PATTERN.test(value)) return false;
	if (origin !== undefined) {
		try {
			const resolved = new URL(value, origin);
			if (resolved.origin !== origin) return false;
			if (resolved.pathname !== "/issues/view") return false;
			if (!ISSUE_PATH_PATTERN.test(`${resolved.pathname}${resolved.search}`)) return false;
		} catch {
			return false;
		}
	}
	return true;
}

export function parsePushPayload(raw: unknown, origin?: string): PushPayload | null {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
	const record = raw as Record<string, unknown>;
	const keys = Object.keys(record);
	if (keys.length !== 2 || !keys.includes("kind") || !keys.includes("path")) return null;
	const kind = record.kind;
	const path = record.path;
	if (!isPushKind(kind)) return null;
	if (!isAllowedPushPath(path, origin)) return null;
	return { kind, path };
}

/**
 * Notification data stored by showNotification is only `{ path }` (no category text or
 * identifiers). Validate it again on click before focusing/navigating anywhere.
 */
export function parseNotificationPath(data: unknown, origin?: string): string | null {
	if (typeof data !== "object" || data === null || Array.isArray(data)) return null;
	const record = data as Record<string, unknown>;
	const keys = Object.keys(record);
	if (keys.length !== 1 || keys[0] !== "path") return null;
	return isAllowedPushPath(record.path, origin) ? record.path : null;
}

export interface PushMessageDataLike {
	text?: () => string;
	json?: () => unknown;
}

/**
 * Read a push message body as JSON, bounded in size. `event.data` is attacker-influenced
 * input from the push service, so a parse failure or an oversized body is simply ignored.
 */
export function readPushMessage(data: PushMessageDataLike | null | undefined): unknown {
	if (!data) return null;
	try {
		if (typeof data.text === "function") {
			const text = data.text();
			if (typeof text !== "string" || text.length === 0 || text.length > MAX_PUSH_PAYLOAD_CHARS) {
				return null;
			}
			return JSON.parse(text);
		}
		if (typeof data.json === "function") return data.json();
	} catch {
		return null;
	}
	return null;
}

export interface PushNotificationOptions {
	body: string;
	tag: string;
	renotify: false;
	data: { path: string };
}

export function pushNotificationOptions(payload: PushPayload): PushNotificationOptions {
	const issueId = issueIdFromPushPath(payload.path);
	return {
		body: PUSH_NOTIFICATION_BODIES[payload.kind],
		// Same issue (either kind) => same tag; different issues stay separate notifications.
		tag: `${PUSH_NOTIFICATION_TAG_PREFIX}${issueId ?? payload.path}`,
		renotify: false,
		data: { path: payload.path },
	};
}

// ── Service worker event handling ────────────────────────────────────────────

export interface PushWindowClient {
	url: string;
	focused: boolean;
	visibilityState: string;
	focus(): Promise<unknown>;
	navigate?(url: string): Promise<unknown>;
}

export interface PushEventLike {
	data: PushMessageDataLike | null;
	waitUntil(promise: Promise<unknown>): void;
}

export interface PushNotificationClickEventLike {
	notification: { close(): void; data?: unknown };
	waitUntil(promise: Promise<unknown>): void;
}

/**
 * The subset of ServiceWorkerGlobalScope the push handlers use. Keeping this explicit
 * lets the same logic be exercised in a vitest unit test without a browser worker.
 */
export interface PushServiceWorkerScope {
	location: { origin: string };
	clients: {
		matchAll(options: {
			type: "window";
			includeUncontrolled: boolean;
		}): Promise<PushWindowClient[]>;
		openWindow(url: string): Promise<unknown>;
	};
	registration: {
		showNotification(title: string, options: PushNotificationOptions): Promise<unknown>;
	};
	addEventListener(type: "push", listener: (event: PushEventLike) => void): void;
	addEventListener(
		type: "notificationclick",
		listener: (event: PushNotificationClickEventLike) => void
	): void;
}

function sameOriginPath(url: string, path: string, origin: string): boolean {
	try {
		const clientUrl = new URL(url);
		const targetUrl = new URL(path, origin);
		return (
			clientUrl.origin === origin &&
			targetUrl.origin === origin &&
			clientUrl.pathname === targetUrl.pathname &&
			clientUrl.search === targetUrl.search
		);
	} catch {
		return false;
	}
}

export function isSameOriginWindow(url: string, origin: string): boolean {
	try {
		return new URL(url).origin === origin;
	} catch {
		return false;
	}
}

/**
 * Prefer a same-origin window already on the issue, then any same-origin window; the
 * click handler focuses it and navigates to the issue so the page re-reads and re-checks
 * access. With no same-origin window open, clicking opens a new one.
 */
export function pickNotificationWindowForIssue(
	clients: readonly PushWindowClient[],
	path: string,
	origin: string
): PushWindowClient | null {
	const sameOrigin = clients.filter((client) => isSameOriginWindow(client.url, origin));
	return (
		sameOrigin.find((client) => sameOriginPath(client.url, path, origin)) ?? sameOrigin[0] ?? null
	);
}

export async function handlePushEvent(
	scope: PushServiceWorkerScope,
	event: PushEventLike
): Promise<void> {
	const payload = parsePushPayload(readPushMessage(event.data), scope.location.origin);
	if (!payload) return;

	// Every push that reaches the device must show a visible notification: WebKit revokes
	// a push subscription that receives a push without one. Duplicate suppression belongs
	// on the server (presence while the realtime hub is available), not here; without the
	// hub a focused tab may occasionally receive an extra alert for the same issue, and the
	// shared issue tag still replaces any existing notification rather than stacking.
	await scope.registration.showNotification(
		PUSH_NOTIFICATION_TITLE,
		pushNotificationOptions(payload)
	);
}

export async function handleNotificationClickEvent(
	scope: PushServiceWorkerScope,
	event: PushNotificationClickEventLike
): Promise<void> {
	const path = parseNotificationPath(event.notification.data, scope.location.origin);
	try {
		event.notification.close();
	} catch {}
	if (!path) return;

	const origin = scope.location.origin;
	let windows: PushWindowClient[] = [];
	try {
		windows = await scope.clients.matchAll({ type: "window", includeUncontrolled: true });
	} catch {}
	const target = pickNotificationWindowForIssue(windows, path, origin);
	if (target) {
		try {
			await target.focus();
		} catch {}
		if (target.navigate) {
			try {
				// Navigating even when the window is already on the issue forces a fresh
				// read, so a long-open tab never shows content its access may no longer allow.
				const navigated = await target.navigate(path);
				if (navigated) return;
			} catch {}
		}
		// Without WindowClient.navigate (or when it failed), focusing an old tab does not
		// prove the page re-read the issue or re-checked access. Fall through to openWindow
		// on the allowlisted issue path, which always performs a fresh load.
	}
	await scope.clients.openWindow(path);
}

export function installPushHandlers(scope: PushServiceWorkerScope): void {
	scope.addEventListener("push", (event) => {
		event.waitUntil(handlePushEvent(scope, event));
	});
	scope.addEventListener("notificationclick", (event) => {
		event.waitUntil(handleNotificationClickEvent(scope, event));
	});
}

// ── Browser capability / permission / subscription helpers ───────────────────

export type PushSupportState = "supported" | "unsupported" | "ios-needs-install";

export interface PushSupportEnv {
	userAgent?: string;
	platform?: string;
	maxTouchPoints?: number;
	standalone?: boolean;
	hasServiceWorker?: boolean;
	hasPushManager?: boolean;
	hasNotification?: boolean;
}

export function isIosUserAgent(userAgent: string, platform = "", maxTouchPoints = 0): boolean {
	return /iPad|iPhone|iPod/.test(userAgent) || (platform === "MacIntel" && maxTouchPoints > 1);
}

export function isStandaloneDisplay(): boolean {
	if (typeof window === "undefined") return false;
	const nav = window.navigator as Navigator & { standalone?: boolean };
	if (nav.standalone === true) return true;
	return (
		typeof window.matchMedia === "function" &&
		window.matchMedia("(display-mode: standalone)").matches
	);
}

/**
 * Web Push needs a secure context with service worker, PushManager and Notification.
 * iOS/iPadOS only exposes them after the site has been added to the Home Screen; say so
 * instead of failing silently or claiming the browser is unsupported.
 */
export function detectPushSupport(env: PushSupportEnv = {}): PushSupportState {
	const userAgent = env.userAgent ?? (typeof navigator !== "undefined" ? navigator.userAgent : "");
	const platform =
		env.platform ??
		(typeof navigator !== "undefined"
			? ((navigator as Navigator & { platform?: string }).platform ?? "")
			: "");
	const maxTouchPoints =
		env.maxTouchPoints ?? (typeof navigator !== "undefined" ? (navigator.maxTouchPoints ?? 0) : 0);
	const standalone = env.standalone ?? isStandaloneDisplay();
	if (isIosUserAgent(userAgent, platform, maxTouchPoints) && !standalone) {
		return "ios-needs-install";
	}
	const serviceWorker =
		typeof navigator !== "undefined"
			? (navigator as Navigator & { serviceWorker?: unknown }).serviceWorker
			: undefined;
	const pushManagerCtor =
		typeof window !== "undefined"
			? (window as Window & { PushManager?: unknown }).PushManager
			: undefined;
	const hasServiceWorker =
		env.hasServiceWorker ?? (serviceWorker !== undefined && serviceWorker !== null);
	const hasPushManager = env.hasPushManager ?? typeof pushManagerCtor === "function";
	const hasNotification = env.hasNotification ?? typeof Notification !== "undefined";
	return hasServiceWorker && hasPushManager && hasNotification ? "supported" : "unsupported";
}

export function readNotificationPermission(): NotificationPermission | null {
	if (typeof Notification === "undefined") return null;
	return Notification.permission;
}

export async function requestNotificationPermission(): Promise<NotificationPermission> {
	if (typeof Notification === "undefined" || typeof Notification.requestPermission !== "function") {
		return "denied";
	}
	return Notification.requestPermission();
}

export function urlBase64ToUint8Array(value: string): Uint8Array {
	const normalized = value.trim().replace(/-/g, "+").replace(/_/g, "/");
	const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
	if (!/^[A-Za-z0-9+/]*={0,2}$/.test(padded)) {
		throw new Error("The VAPID public key is not valid base64url.");
	}
	const binary = atob(padded);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return bytes;
}

export interface PushSubscriptionJsonLike {
	endpoint?: string;
	expirationTime?: number | null;
	keys?: { p256dh?: string; auth?: string };
}

export interface BrowserPushSubscriptionOptions {
	applicationServerKey?: ArrayBuffer | null;
}

export interface BrowserPushSubscription {
	endpoint: string;
	expirationTime: number | null;
	options?: BrowserPushSubscriptionOptions | null;
	toJSON(): PushSubscriptionJsonLike;
	getKey?: (name: "p256dh" | "auth") => ArrayBuffer | null;
	unsubscribe(): Promise<boolean>;
}

export interface BrowserPushManager {
	getSubscription(): Promise<BrowserPushSubscription | null>;
	subscribe(options: {
		userVisibleOnly: boolean;
		applicationServerKey: Uint8Array;
	}): Promise<BrowserPushSubscription>;
}

export interface PushSubscriptionBody {
	endpoint: string;
	expirationTime: number | null;
	keys: { p256dh: string; auth: string };
}

function serviceWorkerContainer(): ServiceWorkerContainer | null {
	if (typeof navigator === "undefined") return null;
	const container = (navigator as Navigator & { serviceWorker?: ServiceWorkerContainer })
		.serviceWorker;
	return container ?? null;
}

function pushManagerOf(
	registration: ServiceWorkerRegistration | null | undefined
): BrowserPushManager | null {
	const manager = (
		registration as
			| (ServiceWorkerRegistration & {
					pushManager?: BrowserPushManager;
			  })
			| null
	)?.pushManager;
	return manager ?? null;
}

/**
 * Resolve a promise, or null after `timeoutMs`. Used so logout never waits forever on a
 * service worker or API call that cannot complete.
 */
export function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | null> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<null>((resolve) => {
		timer = setTimeout(() => resolve(null), timeoutMs);
	});
	return Promise.race([promise, timeout]).finally(() => {
		if (timer !== undefined) clearTimeout(timer);
	});
}

/**
 * Existing browser subscription, if any. Uses getRegistration() rather than `ready` so a
 * page with no active service worker resolves immediately instead of hanging.
 */
export async function getExistingPushSubscription(): Promise<BrowserPushSubscription | null> {
	const container = serviceWorkerContainer();
	if (!container || typeof container.getRegistration !== "function") return null;
	try {
		const registration = await container.getRegistration();
		const manager = pushManagerOf(registration);
		if (!manager || typeof manager.getSubscription !== "function") return null;
		return (await manager.getSubscription()) ?? null;
	} catch {
		return null;
	}
}

/** Wait for the active service worker registration that Base.astro registers. */
export async function waitForServiceWorkerRegistration(
	timeoutMs = 5000
): Promise<ServiceWorkerRegistration | null> {
	const container = serviceWorkerContainer();
	if (!container || !("ready" in container)) return null;
	try {
		return await withTimeout(container.ready, timeoutMs);
	} catch {
		return null;
	}
}

export async function subscribeBrowserPush(publicKey: string): Promise<BrowserPushSubscription> {
	const registration = await waitForServiceWorkerRegistration();
	const manager = pushManagerOf(registration);
	if (!manager) {
		throw new Error("Push notifications are not available in this browser.");
	}
	const existing = await manager.getSubscription();
	if (existing) {
		if (pushSubscriptionKeyState(existing, publicKey) === "match") return existing;
		throw new Error(
			"The existing notification subscription uses a different notification key. Re-enable notifications to replace it."
		);
	}
	const applicationServerKey = urlBase64ToUint8Array(publicKey);
	return manager.subscribe({ userVisibleOnly: true, applicationServerKey });
}

export async function unsubscribeBrowserPush(
	subscription: BrowserPushSubscription | null | undefined
): Promise<boolean> {
	if (!subscription || typeof subscription.unsubscribe !== "function") return false;
	try {
		return await subscription.unsubscribe();
	} catch {
		return false;
	}
}

export const PUSH_CLEANUP_PENDING_KEY = "projektor:push-cleanup-pending";

export const PUSH_CLEANUP_GUIDANCE =
	"Notifications from an earlier sign-in could not be turned off on this browser. Open your browser's site settings for this site and reset its notification permission or clear site data to disconnect this device, then reload this page.";

// safe-ls: this flag holds no user, device, subscription or endpoint identifier, never
// reaches an API request or UI state as identity, and a stale flag only triggers a
// best-effort browser unsubscribe that is retried and cleared on the next load.
export function markPushCleanupPending(): void {
	try {
		localStorage.setItem(PUSH_CLEANUP_PENDING_KEY, "1");
	} catch {}
}

export function clearPushCleanupPending(): void {
	try {
		localStorage.removeItem(PUSH_CLEANUP_PENDING_KEY);
	} catch {}
}

export function isPushCleanupPending(): boolean {
	try {
		return localStorage.getItem(PUSH_CLEANUP_PENDING_KEY) === "1";
	} catch {
		return false;
	}
}

/**
 * Unsubscribe, recording a safe pending-cleanup marker when the browser refuses. The
 * caller can keep going (logout must not block); a later load retries the unsubscribe.
 */
export async function unsubscribePushAndTrackCleanup(
	subscription: BrowserPushSubscription
): Promise<boolean> {
	const ok = await unsubscribeBrowserPush(subscription);
	if (ok) clearPushCleanupPending();
	else markPushCleanupPending();
	return ok;
}

export type PushSubscriptionCleanupResult = "none" | "cleaned" | "failed";

/**
 * Inspect the active service worker registration and unsubscribe any browser subscription
 * that is still present. A missing subscription clears the pending marker; an unreadable
 * registration/subscription returns "failed" and leaves the marker in place.
 */
export async function cleanupBrowserPushSubscription(
	timeoutMs = 1500
): Promise<PushSubscriptionCleanupResult> {
	if (detectPushSupport() !== "supported") return "failed";
	const registration = await waitForServiceWorkerRegistration(timeoutMs);
	const manager = pushManagerOf(registration);
	if (!manager || typeof manager.getSubscription !== "function") return "failed";
	let subscription: BrowserPushSubscription | null;
	try {
		subscription = (await manager.getSubscription()) ?? null;
	} catch {
		return "failed";
	}
	if (!subscription) {
		clearPushCleanupPending();
		return "none";
	}
	return (await unsubscribePushAndTrackCleanup(subscription)) ? "cleaned" : "failed";
}

/**
 * Retry a browser cleanup recorded earlier (logout or account-switch failure). Does
 * nothing when no marker is set, so ordinary page loads never wait on the service worker.
 */
export async function retryPendingPushCleanup(
	timeoutMs = 1500
): Promise<PushSubscriptionCleanupResult> {
	if (!isPushCleanupPending()) return "none";
	const result = await cleanupBrowserPushSubscription(timeoutMs);
	if (result === "none") {
		clearPushCleanupPending();
		return "cleaned";
	}
	return result;
}

export type PushSubscriptionKeyState = "match" | "mismatch" | "unknown";

export function pushSubscriptionApplicationServerKey(
	subscription: BrowserPushSubscription
): Uint8Array | null {
	const key = subscription.options?.applicationServerKey;
	if (!key) return null;
	try {
		const bytes = new Uint8Array(key);
		return bytes.length > 0 ? bytes : null;
	} catch {
		return null;
	}
}

/**
 * Compare the key a browser subscription was created with against the current VAPID
 * public key. Missing/unreadable key metadata is "unknown" rather than a match, so the
 * settings page never treats an unverifiable subscription as active after a rotation.
 */
export function pushSubscriptionKeyState(
	subscription: BrowserPushSubscription,
	publicKey: string
): PushSubscriptionKeyState {
	const actual = pushSubscriptionApplicationServerKey(subscription);
	if (!actual) return "unknown";
	let expected: Uint8Array;
	try {
		expected = urlBase64ToUint8Array(publicKey);
	} catch {
		return "unknown";
	}
	if (actual.length !== expected.length) return "mismatch";
	for (let i = 0; i < actual.length; i++) {
		if (actual[i] !== expected[i]) return "mismatch";
	}
	return "match";
}

export function isPushSubscriptionExpired(
	subscription: Pick<BrowserPushSubscription, "expirationTime">,
	now = Date.now()
): boolean {
	return (
		typeof subscription.expirationTime === "number" &&
		subscription.expirationTime > 0 &&
		subscription.expirationTime <= now
	);
}

function arrayBufferToBase64Url(buffer: ArrayBuffer): string {
	const bytes = new Uint8Array(buffer);
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Convert a PushSubscription into the exact POST /api/push/subscriptions body. */
export function pushSubscriptionBody(
	subscription: BrowserPushSubscription
): PushSubscriptionBody | null {
	let json: PushSubscriptionJsonLike = {};
	try {
		json = subscription.toJSON() ?? {};
	} catch {}
	const endpoint =
		typeof json.endpoint === "string" && json.endpoint ? json.endpoint : subscription.endpoint;
	if (typeof endpoint !== "string" || endpoint.length === 0) return null;

	let p256dh = json.keys?.p256dh;
	let auth = json.keys?.auth;
	if ((!p256dh || !auth) && typeof subscription.getKey === "function") {
		try {
			if (!p256dh) {
				const key = subscription.getKey("p256dh");
				if (key) p256dh = arrayBufferToBase64Url(key);
			}
			if (!auth) {
				const key = subscription.getKey("auth");
				if (key) auth = arrayBufferToBase64Url(key);
			}
		} catch {}
	}
	if (typeof p256dh !== "string" || !p256dh || typeof auth !== "string" || !auth) return null;

	const expirationTime =
		typeof subscription.expirationTime === "number"
			? subscription.expirationTime
			: typeof json.expirationTime === "number"
				? json.expirationTime
				: null;
	return { endpoint, expirationTime, keys: { p256dh, auth } };
}
