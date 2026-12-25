import { describe, expect, it, vi } from "vitest";
import {
	type BrowserPushSubscription,
	clearPushCleanupPending,
	detectPushSupport,
	handleNotificationClickEvent,
	handlePushEvent,
	installPushHandlers,
	isAllowedPushPath,
	isIosUserAgent,
	isPushCleanupPending,
	isPushSubscriptionExpired,
	issueIdFromPushPath,
	markPushCleanupPending,
	PUSH_CLEANUP_GUIDANCE,
	PUSH_CLEANUP_PENDING_KEY,
	PUSH_NOTIFICATION_TAG_PREFIX,
	PUSH_NOTIFICATION_TITLE,
	type PushEventLike,
	type PushNotificationClickEventLike,
	type PushPayload,
	type PushServiceWorkerScope,
	type PushWindowClient,
	parseNotificationPath,
	parsePushPayload,
	pickNotificationWindowForIssue,
	pushNotificationOptions,
	pushSubscriptionBody,
	pushSubscriptionKeyState,
	readPushMessage,
	retryPendingPushCleanup,
	subscribeBrowserPush,
	unsubscribeBrowserPush,
	unsubscribePushAndTrackCleanup,
	urlBase64ToUint8Array,
	withTimeout,
} from "./push";

const ISSUE_ID = "11111111-2222-4333-8444-555555555555";
const ISSUE_PATH = `/issues/view?id=${ISSUE_ID}`;
const ORIGIN = "https://projektor.example";

function messageData(payload: unknown) {
	const text = typeof payload === "string" ? payload : JSON.stringify(payload);
	return { text: () => text };
}

function fakeScope(windows: PushWindowClient[] = []) {
	const showNotification = vi.fn().mockResolvedValue(undefined);
	const openWindow = vi.fn().mockResolvedValue(undefined);
	const matchAll = vi.fn().mockResolvedValue(windows);
	const listeners = new Map<string, (event: unknown) => void>();
	const scope = {
		location: { origin: ORIGIN },
		clients: { matchAll, openWindow },
		registration: { showNotification },
		addEventListener(type: string, listener: (event: unknown) => void) {
			listeners.set(type, listener);
		},
	} as unknown as PushServiceWorkerScope;
	return { scope, showNotification, openWindow, matchAll, listeners };
}

type FakeWindowClient = PushWindowClient & {
	focus: ReturnType<typeof vi.fn>;
	navigate?: ReturnType<typeof vi.fn>;
};

function windowClient(
	url: string,
	options: { focused?: boolean; visibilityState?: string; navigate?: boolean } = {}
): FakeWindowClient {
	return {
		url,
		focused: options.focused ?? false,
		visibilityState: options.visibilityState ?? "visible",
		focus: vi.fn().mockResolvedValue(undefined),
		...(options.navigate === false ? {} : { navigate: vi.fn().mockResolvedValue({}) }),
	};
}

function pushEvent(data: unknown): PushEventLike {
	return {
		data: data === null ? null : messageData(data),
		waitUntil: vi.fn(),
	};
}

function clickEvent(
	data: unknown,
	options: { close?: () => void } = {}
): PushNotificationClickEventLike & { notification: { close: ReturnType<typeof vi.fn> } } {
	return {
		notification: {
			close: vi.fn(options.close),
			data,
		},
		waitUntil: vi.fn(),
	};
}

function subscriptionWithKey(
	applicationServerKey: ArrayBuffer | null | undefined
): BrowserPushSubscription {
	return {
		endpoint: "https://push.example/key",
		expirationTime: null,
		...(applicationServerKey === undefined ? {} : { options: { applicationServerKey } }),
		toJSON: () => ({}),
		unsubscribe: vi.fn().mockResolvedValue(true),
	};
}

describe("push payload validation", () => {
	it("accepts the two contract kinds with an allowlisted issue path", () => {
		expect(parsePushPayload({ kind: "assignment", path: ISSUE_PATH }, ORIGIN)).toEqual({
			kind: "assignment",
			path: ISSUE_PATH,
		});
		expect(parsePushPayload({ kind: "reply", path: ISSUE_PATH }, ORIGIN)).toEqual({
			kind: "reply",
			path: ISSUE_PATH,
		});
	});

	it("rejects malformed payloads and any extra field", () => {
		expect(parsePushPayload(null)).toBeNull();
		expect(parsePushPayload("assignment")).toBeNull();
		expect(parsePushPayload([])).toBeNull();
		expect(parsePushPayload({ kind: "mention", path: ISSUE_PATH })).toBeNull();
		expect(parsePushPayload({ kind: "assignment" })).toBeNull();
		expect(parsePushPayload({ path: ISSUE_PATH })).toBeNull();
		expect(
			parsePushPayload({ kind: "assignment", path: ISSUE_PATH, title: "Secret issue title" })
		).toBeNull();
	});

	it("allowlists only the fixed same-origin issue route", () => {
		for (const bad of [
			`https://evil.example${ISSUE_PATH}`,
			`//evil.example${ISSUE_PATH}`,
			`${ISSUE_PATH}&next=https://evil.example`,
			`${ISSUE_PATH}#fragment`,
			"/issues/view?id=not-a-uuid",
			`/issues/view?id=${ISSUE_ID}/extra`,
			`/projects/PROJ/issues/1/title`,
			`/issues/view?id=${ISSUE_ID.toUpperCase().replace(/-/g, "")}`,
		]) {
			expect(parsePushPayload({ kind: "assignment", path: bad }, ORIGIN), bad).toBeNull();
		}
		expect(isAllowedPushPath(ISSUE_PATH, ORIGIN)).toBe(true);
		expect(isAllowedPushPath(ISSUE_PATH, "https://other.example")).toBe(true);
	});

	it("validates the stored notification data as path-only", () => {
		expect(parseNotificationPath({ path: ISSUE_PATH }, ORIGIN)).toBe(ISSUE_PATH);
		expect(parseNotificationPath({ path: ISSUE_PATH, kind: "reply" }, ORIGIN)).toBeNull();
		expect(parseNotificationPath({ path: "https://evil.example/x" }, ORIGIN)).toBeNull();
		expect(parseNotificationPath(ISSUE_PATH, ORIGIN)).toBeNull();
		expect(parseNotificationPath({}, ORIGIN)).toBeNull();
	});
});

describe("push message reading", () => {
	it("parses a small JSON message through text()", () => {
		expect(readPushMessage(messageData({ kind: "reply", path: ISSUE_PATH }))).toEqual({
			kind: "reply",
			path: ISSUE_PATH,
		});
	});

	it("falls back to json() when text() is unavailable", () => {
		expect(readPushMessage({ json: () => ({ kind: "reply", path: ISSUE_PATH }) })).toEqual({
			kind: "reply",
			path: ISSUE_PATH,
		});
	});

	it("drops malformed, empty, throwing and oversized messages", () => {
		expect(readPushMessage(null)).toBeNull();
		expect(readPushMessage({})).toBeNull();
		expect(readPushMessage(messageData(""))).toBeNull();
		expect(readPushMessage(messageData("not json"))).toBeNull();
		expect(readPushMessage(messageData("x".repeat(600)))).toBeNull();
		expect(
			readPushMessage({
				text: () => {
					throw new Error("no body");
				},
			})
		).toBeNull();
		expect(
			readPushMessage({
				json: () => {
					throw new Error("bad json");
				},
			})
		).toBeNull();
	});
});

describe("generic notification copy", () => {
	it("uses fixed category text with no issue or project content", () => {
		const payload: PushPayload = { kind: "assignment", path: ISSUE_PATH };
		expect(PUSH_NOTIFICATION_TITLE).toBe("New activity");
		expect(pushNotificationOptions(payload)).toEqual({
			body: "You have a new assignment",
			tag: `${PUSH_NOTIFICATION_TAG_PREFIX}${ISSUE_ID}`,
			renotify: false,
			data: { path: ISSUE_PATH },
		});
		expect(pushNotificationOptions({ kind: "reply", path: ISSUE_PATH })).toEqual({
			body: "You have a new reply",
			tag: `${PUSH_NOTIFICATION_TAG_PREFIX}${ISSUE_ID}`,
			renotify: false,
			data: { path: ISSUE_PATH },
		});
		expect(PUSH_NOTIFICATION_TAG_PREFIX).toBe("projektor-issue:");
	});

	it("gives every push for the same issue the same tag so repeats replace, not stack", () => {
		const assignment = pushNotificationOptions({ kind: "assignment", path: ISSUE_PATH });
		const reply = pushNotificationOptions({ kind: "reply", path: ISSUE_PATH });
		expect(assignment.tag).toBe(reply.tag);
		expect(assignment.tag).toBe(`projektor-issue:${ISSUE_ID}`);
		expect(assignment.data).toEqual(reply.data);

		const otherIssue = pushNotificationOptions({
			kind: "assignment",
			path: "/issues/view?id=22222222-3333-4444-8555-666666666666",
		});
		expect(otherIssue.tag).toBe("projektor-issue:22222222-3333-4444-8555-666666666666");
		expect(otherIssue.tag).not.toBe(assignment.tag);
	});
});

describe("push always shows a visible notification", () => {
	it("shows a generic notification even when a focused same-origin window is on the same issue", async () => {
		const focusedExact = windowClient(`${ORIGIN}${ISSUE_PATH}`, {
			focused: true,
			visibilityState: "visible",
		});
		const focusedPretty = windowClient(`${ORIGIN}/projects/PROJ/issues/42/title`, {
			focused: true,
			visibilityState: "visible",
		});
		const hidden = windowClient(`${ORIGIN}${ISSUE_PATH}`, {
			focused: true,
			visibilityState: "hidden",
		});
		const { scope, showNotification, matchAll } = fakeScope([focusedExact, focusedPretty, hidden]);
		await handlePushEvent(scope, pushEvent({ kind: "assignment", path: ISSUE_PATH }));
		// WebKit requires a visible notification for every delivered push; the SW must not
		// query or suppress focused pages.
		expect(matchAll).not.toHaveBeenCalled();
		expect(showNotification).toHaveBeenCalledTimes(1);
		expect(showNotification).toHaveBeenCalledWith(PUSH_NOTIFICATION_TITLE, {
			body: "You have a new assignment",
			tag: `projektor-issue:${ISSUE_ID}`,
			renotify: false,
			data: { path: ISSUE_PATH },
		});
	});

	it("shows a reply notification for a focused pretty-URL tab without querying pages", async () => {
		const focusedPretty = windowClient(`${ORIGIN}/projects/PROJ/issues/42/title`, {
			focused: true,
			visibilityState: "visible",
		});
		const { scope, showNotification, matchAll } = fakeScope([focusedPretty]);
		await handlePushEvent(scope, pushEvent({ kind: "reply", path: ISSUE_PATH }));
		expect(matchAll).not.toHaveBeenCalled();
		expect(showNotification).toHaveBeenCalledWith(PUSH_NOTIFICATION_TITLE, {
			body: "You have a new reply",
			tag: `projektor-issue:${ISSUE_ID}`,
			renotify: false,
			data: { path: ISSUE_PATH },
		});
	});

	it("shows the notification without checking windows for an invalid payload", async () => {
		const { scope, showNotification, matchAll } = fakeScope();
		await handlePushEvent(scope, pushEvent({ kind: "assignment", path: "https://evil.example/x" }));
		expect(matchAll).not.toHaveBeenCalled();
		expect(showNotification).not.toHaveBeenCalled();
	});

	it("ignores a push with no data", async () => {
		const { scope, showNotification } = fakeScope();
		await handlePushEvent(scope, pushEvent(null));
		expect(showNotification).not.toHaveBeenCalled();
	});

	it("extracts the issue id from the validated push path for the notification tag", () => {
		expect(issueIdFromPushPath(ISSUE_PATH)).toBe(ISSUE_ID);
		expect(issueIdFromPushPath("/projects/PROJ/issues/42/title")).toBeNull();
		expect(issueIdFromPushPath(`https://evil.example${ISSUE_PATH}`)).toBeNull();
	});
});

describe("notificationclick navigation", () => {
	it("focuses a same-origin window and navigates it to the issue (fresh read)", async () => {
		const client = windowClient(`${ORIGIN}${ISSUE_PATH}`);
		const { scope, openWindow } = fakeScope([client]);
		const event = clickEvent({ path: ISSUE_PATH });
		await handleNotificationClickEvent(scope, event);
		expect(event.notification.close).toHaveBeenCalled();
		expect(client.focus).toHaveBeenCalledTimes(1);
		expect(client.navigate).toHaveBeenCalledWith(ISSUE_PATH);
		expect(openWindow).not.toHaveBeenCalled();
	});

	it("prefers the window already on the issue and navigates other same-origin windows too", async () => {
		const other = windowClient(`${ORIGIN}/my-issues`);
		const target = windowClient(`${ORIGIN}${ISSUE_PATH}`);
		expect(pickNotificationWindowForIssue([other, target], ISSUE_PATH, ORIGIN)).toBe(target);
		const { scope, openWindow } = fakeScope([other]);
		await handleNotificationClickEvent(scope, clickEvent({ path: ISSUE_PATH }));
		expect(other.focus).toHaveBeenCalledTimes(1);
		expect(other.navigate).toHaveBeenCalledWith(ISSUE_PATH);
		expect(openWindow).not.toHaveBeenCalled();
	});

	it("opens a new window when no same-origin window is open (cross-origin is ignored)", async () => {
		const foreign = windowClient(`https://other.example${ISSUE_PATH}`);
		const { scope, openWindow } = fakeScope([foreign]);
		await handleNotificationClickEvent(scope, clickEvent({ path: ISSUE_PATH }));
		expect(foreign.focus).not.toHaveBeenCalled();
		expect(openWindow).toHaveBeenCalledWith(ISSUE_PATH);
	});

	it("falls back to a new window when focusing or navigating the old one fails", async () => {
		const client = windowClient(`${ORIGIN}${ISSUE_PATH}`);
		(client.navigate as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
			new Error("navigate failed")
		);
		const { scope, openWindow } = fakeScope([client]);
		await handleNotificationClickEvent(scope, clickEvent({ path: ISSUE_PATH }));
		expect(client.focus).toHaveBeenCalled();
		expect(openWindow).toHaveBeenCalledWith(ISSUE_PATH);
	});

	it("ignores notification data that is not an allowlisted issue payload", async () => {
		const client = windowClient(`${ORIGIN}/`);
		const { scope, openWindow } = fakeScope([client]);
		const event = clickEvent({ path: "https://evil.example/steal" });
		await handleNotificationClickEvent(scope, event);
		expect(event.notification.close).toHaveBeenCalled();
		expect(client.focus).not.toHaveBeenCalled();
		expect(openWindow).not.toHaveBeenCalled();
	});

	it("opens a fresh window when navigate() is unavailable, even on the issue path", async () => {
		const client = windowClient(`${ORIGIN}${ISSUE_PATH}`, { navigate: false });
		const { scope, openWindow } = fakeScope([client]);
		await handleNotificationClickEvent(scope, clickEvent({ path: ISSUE_PATH }));
		expect(client.focus).toHaveBeenCalledTimes(1);
		expect(openWindow).toHaveBeenCalledWith(ISSUE_PATH);
	});
});

describe("service-worker handler registration", () => {
	it("installs push and notificationclick listeners that pass waitUntil promises", async () => {
		const { scope, showNotification, listeners } = fakeScope();
		installPushHandlers(scope);
		expect([...listeners.keys()].sort()).toEqual(["notificationclick", "push"]);

		const pushWaits: Promise<unknown>[] = [];
		const push: PushEventLike = {
			data: messageData({ kind: "assignment", path: ISSUE_PATH }),
			waitUntil: (promise) => {
				pushWaits.push(promise);
			},
		};
		listeners.get("push")?.(push);
		expect(pushWaits).toHaveLength(1);
		await Promise.all(pushWaits);
		expect(showNotification).toHaveBeenCalledTimes(1);

		const clickWaits: Promise<unknown>[] = [];
		const click: PushNotificationClickEventLike = {
			notification: { close: vi.fn(), data: { path: ISSUE_PATH } },
			waitUntil: (promise) => {
				clickWaits.push(promise);
			},
		};
		listeners.get("notificationclick")?.(click);
		expect(clickWaits).toHaveLength(1);
		await Promise.all(clickWaits);
	});
});

describe("browser support detection", () => {
	it("recognises iPhone, iPad and iPadOS desktop-mode user agents", () => {
		expect(isIosUserAgent("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)")).toBe(true);
		expect(isIosUserAgent("Mozilla/5.0 (iPad; CPU OS 16_6 like Mac OS X)")).toBe(true);
		expect(isIosUserAgent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", "MacIntel", 5)).toBe(
			true
		);
		expect(isIosUserAgent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", "MacIntel", 0)).toBe(
			false
		);
		expect(isIosUserAgent("Mozilla/5.0 (X11; Linux x86_64) Firefox/120.0")).toBe(false);
	});

	it("explains the iOS Home Screen requirement instead of reporting unsupported", () => {
		expect(
			detectPushSupport({
				userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)",
				standalone: false,
				hasServiceWorker: true,
				hasPushManager: true,
				hasNotification: true,
			})
		).toBe("ios-needs-install");
		expect(
			detectPushSupport({
				userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)",
				standalone: true,
				hasServiceWorker: true,
				hasPushManager: true,
				hasNotification: true,
			})
		).toBe("supported");
	});

	it("reports unsupported when any required API is missing", () => {
		const base = {
			userAgent: "Mozilla/5.0 (X11; Linux x86_64) Chrome/120.0",
			standalone: false,
			hasServiceWorker: true,
			hasPushManager: true,
			hasNotification: true,
		};
		expect(detectPushSupport(base)).toBe("supported");
		expect(detectPushSupport({ ...base, hasServiceWorker: false })).toBe("unsupported");
		expect(detectPushSupport({ ...base, hasPushManager: false })).toBe("unsupported");
		expect(detectPushSupport({ ...base, hasNotification: false })).toBe("unsupported");
	});
});

describe("VAPID key and subscription helpers", () => {
	it("decodes base64url VAPID keys into bytes and rejects invalid input", () => {
		expect([...urlBase64ToUint8Array("AQID")]).toEqual([1, 2, 3]);
		expect([...urlBase64ToUint8Array("AQIDBA")]).toEqual([1, 2, 3, 4]);
		expect(() => urlBase64ToUint8Array("not valid!")).toThrow();
	});

	it("builds the exact contract body from the subscription JSON", () => {
		const subscription: BrowserPushSubscription = {
			endpoint: "https://push.example/sub/1",
			expirationTime: 1700000000,
			toJSON: () => ({
				endpoint: "https://push.example/sub/1",
				expirationTime: 1700000000,
				keys: { p256dh: "p256dh-key", auth: "auth-key" },
			}),
			unsubscribe: vi.fn().mockResolvedValue(true),
		};
		expect(pushSubscriptionBody(subscription)).toEqual({
			endpoint: "https://push.example/sub/1",
			expirationTime: 1700000000,
			keys: { p256dh: "p256dh-key", auth: "auth-key" },
		});
	});

	it("falls back to getKey() when toJSON omits the keys, and rejects missing data", () => {
		const key = (bytes: number[]) => new Uint8Array(bytes).buffer;
		const subscription: BrowserPushSubscription = {
			endpoint: "https://push.example/sub/2",
			expirationTime: null,
			toJSON: () => ({ endpoint: "https://push.example/sub/2" }),
			getKey: (name) => (name === "p256dh" ? key([1, 2, 3, 4]) : key([5, 6, 7])),
			unsubscribe: vi.fn(),
		};
		expect(pushSubscriptionBody(subscription)).toEqual({
			endpoint: "https://push.example/sub/2",
			expirationTime: null,
			keys: { p256dh: "AQIDBA", auth: "BQYH" },
		});

		const missingEndpoint: BrowserPushSubscription = {
			endpoint: "",
			expirationTime: null,
			toJSON: () => ({}),
			unsubscribe: vi.fn(),
		};
		expect(pushSubscriptionBody(missingEndpoint)).toBeNull();

		const missingKeys: BrowserPushSubscription = {
			endpoint: "https://push.example/sub/3",
			expirationTime: null,
			toJSON: () => ({ endpoint: "https://push.example/sub/3" }),
			unsubscribe: vi.fn(),
		};
		expect(pushSubscriptionBody(missingKeys)).toBeNull();
	});

	it("detects expired subscriptions", () => {
		expect(isPushSubscriptionExpired({ expirationTime: null }, 1000)).toBe(false);
		expect(isPushSubscriptionExpired({ expirationTime: 0 }, 1000)).toBe(false);
		expect(isPushSubscriptionExpired({ expirationTime: 2000 }, 1000)).toBe(false);
		expect(isPushSubscriptionExpired({ expirationTime: 1000 }, 1000)).toBe(true);
		expect(isPushSubscriptionExpired({ expirationTime: 999 }, 1000)).toBe(true);
	});

	it("unsubscribes best-effort and reports failure", async () => {
		const ok = { unsubscribe: vi.fn().mockResolvedValue(true) };
		expect(await unsubscribeBrowserPush(ok as unknown as BrowserPushSubscription)).toBe(true);
		const failing = { unsubscribe: vi.fn().mockRejectedValue(new Error("gone")) };
		expect(await unsubscribeBrowserPush(failing as unknown as BrowserPushSubscription)).toBe(false);
		expect(await unsubscribeBrowserPush(null)).toBe(false);
	});

	it("bounds awaits with withTimeout", async () => {
		expect(await withTimeout(Promise.resolve("done"), 50)).toBe("done");
		expect(await withTimeout(new Promise<string>(() => {}), 5)).toBeNull();
	});

	it("compares the browser subscription key with the current VAPID key", () => {
		const matching = subscriptionWithKey(new Uint8Array([1, 2, 3]).buffer);
		expect(pushSubscriptionKeyState(matching, "AQID")).toBe("match");
		expect(
			pushSubscriptionKeyState(subscriptionWithKey(new Uint8Array([9, 9, 9]).buffer), "AQID")
		).toBe("mismatch");
		expect(pushSubscriptionKeyState(subscriptionWithKey(null), "AQID")).toBe("unknown");
		expect(pushSubscriptionKeyState(subscriptionWithKey(undefined), "AQID")).toBe("unknown");
		expect(pushSubscriptionKeyState(subscriptionWithKey(new ArrayBuffer(0)), "AQID")).toBe(
			"unknown"
		);
		expect(pushSubscriptionKeyState(matching, "not-valid!")).toBe("unknown");
	});

	it("returns an existing subscription whose key matches and refuses to reuse another key", async () => {
		const matching = subscriptionWithKey(new Uint8Array([1, 2, 3]).buffer);
		const mismatched = subscriptionWithKey(new Uint8Array([9, 9, 9]).buffer);
		const original = Object.getOwnPropertyDescriptor(navigator, "serviceWorker");
		const stubManager = (subscription: BrowserPushSubscription | null) => {
			const manager = {
				getSubscription: vi.fn().mockResolvedValue(subscription),
				subscribe: vi.fn(),
			};
			const registration = { pushManager: manager };
			Object.defineProperty(navigator, "serviceWorker", {
				configurable: true,
				value: {
					ready: Promise.resolve(registration),
					getRegistration: vi.fn().mockResolvedValue(registration),
				},
			});
			return manager;
		};
		try {
			const matchingManager = stubManager(matching);
			expect(await subscribeBrowserPush("AQID")).toBe(matching);
			expect(matchingManager.subscribe).not.toHaveBeenCalled();

			const mismatchedManager = stubManager(mismatched);
			await expect(subscribeBrowserPush("AQID")).rejects.toThrow(/different notification key/i);
			expect(mismatchedManager.subscribe).not.toHaveBeenCalled();
		} finally {
			if (original) {
				Object.defineProperty(navigator, "serviceWorker", original);
			} else {
				delete (navigator as unknown as Record<string, unknown>).serviceWorker;
			}
		}
	});

	it("persists only a non-identifying cleanup marker and clears it", () => {
		localStorage.removeItem(PUSH_CLEANUP_PENDING_KEY);
		expect(isPushCleanupPending()).toBe(false);
		markPushCleanupPending();
		expect(isPushCleanupPending()).toBe(true);
		expect(localStorage.getItem(PUSH_CLEANUP_PENDING_KEY)).toBe("1");
		expect(PUSH_CLEANUP_GUIDANCE).toMatch(/site settings/i);
		clearPushCleanupPending();
		expect(isPushCleanupPending()).toBe(false);
	});

	it("tracks a failed browser cleanup in the pending marker", async () => {
		clearPushCleanupPending();
		const failing = subscriptionWithKey(undefined);
		failing.unsubscribe = vi.fn().mockResolvedValue(false);
		expect(await unsubscribePushAndTrackCleanup(failing)).toBe(false);
		expect(isPushCleanupPending()).toBe(true);

		const ok = subscriptionWithKey(undefined);
		ok.unsubscribe = vi.fn().mockResolvedValue(true);
		expect(await unsubscribePushAndTrackCleanup(ok)).toBe(true);
		expect(isPushCleanupPending()).toBe(false);
	});

	it("does not touch the service worker when no cleanup is pending", async () => {
		clearPushCleanupPending();
		await expect(retryPendingPushCleanup()).resolves.toBe("none");
	});
});
