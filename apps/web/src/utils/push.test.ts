import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	type BrowserPushSubscription,
	detectPushSupport,
	handleNotificationClickEvent,
	handlePushEvent,
	hasFocusedWindowForIssue,
	installPushHandlers,
	isAllowedPushPath,
	isIosUserAgent,
	isPushSubscriptionExpired,
	issueIdFromPushPath,
	PUSH_NOTIFICATION_TAG_PREFIX,
	PUSH_NOTIFICATION_TITLE,
	PUSH_VIEWING_ISSUE_MESSAGE_TYPE,
	PUSH_VIEWING_ISSUE_TIMEOUT_MS,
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
	queryFocusedIssueViewers,
	readPushMessage,
	unsubscribeBrowserPush,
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

// A tiny MessageChannel stand-in: the worker receives replies on port1 after the page
// posts on the transferred port2. Replies arrive on a later macrotask like a real port.
class FakeMessagePort {
	onmessage: ((event: { data?: unknown }) => void) | null = null;
	peer: FakeMessagePort | null = null;
	closed = false;
	start() {}
	close() {
		this.closed = true;
	}
	postMessage(data: unknown) {
		if (this.closed || !this.peer) return;
		const peer = this.peer;
		setTimeout(() => peer.onmessage?.({ data }), 0);
	}
}

class FakeMessageChannel {
	port1 = new FakeMessagePort();
	port2 = new FakeMessagePort();
	constructor() {
		this.port1.peer = this.port2;
		this.port2.peer = this.port1;
	}
}

beforeEach(() => {
	vi.stubGlobal("MessageChannel", FakeMessageChannel);
});

function addPostMessage(
	client: FakeWindowClient,
	handler: (message: unknown, transfer?: Transferable[]) => void
) {
	const postMessage = vi.fn(handler);
	client.postMessage = postMessage as unknown as PushWindowClient["postMessage"];
	return postMessage;
}

function transferredPort(transfer?: Transferable[]): FakeMessagePort {
	const port = transfer?.[0] as unknown as FakeMessagePort | undefined;
	if (!port) throw new Error("expected a transferred MessagePort");
	return port;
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

describe("focused-window suppression", () => {
	it("suppresses only a visible and focused same-origin window on the same issue", () => {
		const focused = windowClient(`${ORIGIN}${ISSUE_PATH}`, {
			focused: true,
			visibilityState: "visible",
		});
		expect(hasFocusedWindowForIssue([focused], ISSUE_PATH, ORIGIN)).toBe(true);

		const hidden = windowClient(`${ORIGIN}${ISSUE_PATH}`, {
			focused: true,
			visibilityState: "hidden",
		});
		const unfocused = windowClient(`${ORIGIN}${ISSUE_PATH}`, {
			focused: false,
			visibilityState: "visible",
		});
		const otherPage = windowClient(`${ORIGIN}/issues/view?id=another-issue`, {
			focused: true,
			visibilityState: "visible",
		});
		const otherOrigin = windowClient(`https://other.example${ISSUE_PATH}`, {
			focused: true,
			visibilityState: "visible",
		});
		expect(hasFocusedWindowForIssue([hidden], ISSUE_PATH, ORIGIN)).toBe(false);
		expect(hasFocusedWindowForIssue([unfocused], ISSUE_PATH, ORIGIN)).toBe(false);
		expect(hasFocusedWindowForIssue([otherPage], ISSUE_PATH, ORIGIN)).toBe(false);
		expect(hasFocusedWindowForIssue([otherOrigin], ISSUE_PATH, ORIGIN)).toBe(false);
	});

	it("shows the notification without even checking windows for an invalid payload", async () => {
		const { scope, showNotification, matchAll } = fakeScope();
		await handlePushEvent(scope, pushEvent({ kind: "assignment", path: "https://evil.example/x" }));
		expect(matchAll).not.toHaveBeenCalled();
		expect(showNotification).not.toHaveBeenCalled();
	});

	it("shows a generic notification when no focused window is reading the issue", async () => {
		const { scope, showNotification, matchAll } = fakeScope([
			windowClient(`${ORIGIN}${ISSUE_PATH}`, { focused: false }),
		]);
		await handlePushEvent(scope, pushEvent({ kind: "assignment", path: ISSUE_PATH }));
		expect(matchAll).toHaveBeenCalledWith({ type: "window", includeUncontrolled: true });
		expect(showNotification).toHaveBeenCalledTimes(1);
		expect(showNotification).toHaveBeenCalledWith(PUSH_NOTIFICATION_TITLE, {
			body: "You have a new assignment",
			tag: `projektor-issue:${ISSUE_ID}`,
			renotify: false,
			data: { path: ISSUE_PATH },
		});
	});

	it("suppresses the notification when the focused window is reading the same issue", async () => {
		const { scope, showNotification } = fakeScope([
			windowClient(`${ORIGIN}${ISSUE_PATH}`, { focused: true, visibilityState: "visible" }),
		]);
		await handlePushEvent(scope, pushEvent({ kind: "reply", path: ISSUE_PATH }));
		expect(showNotification).not.toHaveBeenCalled();
	});

	it("still shows the notification when the window query fails (fail open)", async () => {
		const { scope, showNotification, matchAll } = fakeScope();
		matchAll.mockRejectedValueOnce(new Error("clients unavailable"));
		await handlePushEvent(scope, pushEvent({ kind: "reply", path: ISSUE_PATH }));
		expect(showNotification).toHaveBeenCalledWith(PUSH_NOTIFICATION_TITLE, {
			body: "You have a new reply",
			tag: `projektor-issue:${ISSUE_ID}`,
			renotify: false,
			data: { path: ISSUE_PATH },
		});
	});

	it("ignores a push with no data", async () => {
		const { scope, showNotification } = fakeScope();
		await handlePushEvent(scope, pushEvent(null));
		expect(showNotification).not.toHaveBeenCalled();
	});
});

describe("focused issue viewing query (pretty URLs)", () => {
	it("extracts the issue id from the validated push path", () => {
		expect(issueIdFromPushPath(ISSUE_PATH)).toBe(ISSUE_ID);
		expect(issueIdFromPushPath("/projects/PROJ/issues/42/title")).toBeNull();
		expect(issueIdFromPushPath(`https://evil.example${ISSUE_PATH}`)).toBeNull();
	});

	it("suppresses the push when a focused pretty-URL issue tab replies true", async () => {
		const client = windowClient(`${ORIGIN}/projects/PROJ/issues/42/title`, {
			focused: true,
			visibilityState: "visible",
		});
		const postMessage = addPostMessage(client, (message, transfer) => {
			expect(message).toEqual({ type: PUSH_VIEWING_ISSUE_MESSAGE_TYPE, issueId: ISSUE_ID });
			expect(transfer).toHaveLength(1);
			transferredPort(transfer).postMessage(true);
		});
		const { scope, showNotification } = fakeScope([client]);

		await handlePushEvent(scope, pushEvent({ kind: "assignment", path: ISSUE_PATH }));

		expect(postMessage).toHaveBeenCalledTimes(1);
		expect(showNotification).not.toHaveBeenCalled();
	});

	it("shows the push when the focused tab answers false or a non-boolean", async () => {
		for (const answer of [false, "true", { viewing: true }, null]) {
			const client = windowClient(`${ORIGIN}/projects/PROJ/issues/42/title`, { focused: true });
			addPostMessage(client, (_message, transfer) => {
				transferredPort(transfer).postMessage(answer);
			});
			const { scope, showNotification } = fakeScope([client]);

			await handlePushEvent(scope, pushEvent({ kind: "reply", path: ISSUE_PATH }));

			expect(showNotification, String(answer)).toHaveBeenCalledTimes(1);
		}
	});

	it("suppresses when any focused tab answers true", async () => {
		const notViewing = windowClient(`${ORIGIN}/projects/PROJ/issues/1/one`, { focused: true });
		addPostMessage(notViewing, (_message, transfer) => {
			transferredPort(transfer).postMessage(false);
		});
		const viewing = windowClient(`${ORIGIN}/projects/PROJ/issues/2/two`, { focused: true });
		addPostMessage(viewing, (_message, transfer) => {
			transferredPort(transfer).postMessage(true);
		});
		const { scope, showNotification } = fakeScope([notViewing, viewing]);

		await handlePushEvent(scope, pushEvent({ kind: "assignment", path: ISSUE_PATH }));

		expect(showNotification).not.toHaveBeenCalled();
	});

	it("shows the push when the focused tab does not answer before the short timeout", async () => {
		const client = windowClient(`${ORIGIN}/projects/PROJ/issues/42/title`, {
			focused: true,
			visibilityState: "visible",
		});
		const postMessage = addPostMessage(client, () => {});
		const { scope, showNotification } = fakeScope([client]);

		await handlePushEvent(scope, pushEvent({ kind: "assignment", path: ISSUE_PATH }));

		expect(PUSH_VIEWING_ISSUE_TIMEOUT_MS).toBe(300);
		expect(postMessage).toHaveBeenCalledTimes(1);
		expect(showNotification).toHaveBeenCalledTimes(1);
	});

	it("does not ask hidden, unfocused or cross-origin windows", async () => {
		const hidden = windowClient(`${ORIGIN}/projects/PROJ/issues/1/one`, {
			focused: true,
			visibilityState: "hidden",
		});
		const hiddenPost = addPostMessage(hidden, () => {});
		const unfocused = windowClient(`${ORIGIN}/projects/PROJ/issues/1/one`, {
			focused: false,
			visibilityState: "visible",
		});
		const unfocusedPost = addPostMessage(unfocused, () => {});
		const foreign = windowClient("https://other.example/projects/PROJ/issues/1/one", {
			focused: true,
			visibilityState: "visible",
		});
		const foreignPost = addPostMessage(foreign, () => {});
		const { scope, showNotification } = fakeScope([hidden, unfocused, foreign]);

		await handlePushEvent(scope, pushEvent({ kind: "assignment", path: ISSUE_PATH }));

		expect(hiddenPost).not.toHaveBeenCalled();
		expect(unfocusedPost).not.toHaveBeenCalled();
		expect(foreignPost).not.toHaveBeenCalled();
		expect(showNotification).toHaveBeenCalledTimes(1);
	});

	it("keeps the exact-path fast path without messaging the focused tab", async () => {
		const client = windowClient(`${ORIGIN}${ISSUE_PATH}`, {
			focused: true,
			visibilityState: "visible",
		});
		const postMessage = addPostMessage(client, () => {});
		const { scope, showNotification } = fakeScope([client]);

		await handlePushEvent(scope, pushEvent({ kind: "assignment", path: ISSUE_PATH }));

		expect(postMessage).not.toHaveBeenCalled();
		expect(showNotification).not.toHaveBeenCalled();
	});

	it("shows immediately when a focused tab has no postMessage support", async () => {
		const client = windowClient(`${ORIGIN}/projects/PROJ/issues/42/title`, { focused: true });
		const { scope, showNotification } = fakeScope([client]);

		await handlePushEvent(scope, pushEvent({ kind: "assignment", path: ISSUE_PATH }));

		expect(showNotification).toHaveBeenCalledTimes(1);
	});

	it("times out politely and closes the worker port when no page replies", async () => {
		const client = windowClient(`${ORIGIN}/projects/PROJ/issues/42/title`, {
			focused: true,
			visibilityState: "visible",
		});
		const postMessage = addPostMessage(client, () => {});
		const channels: FakeMessageChannel[] = [];
		const started = Date.now();

		const viewing = await queryFocusedIssueViewers([client], ISSUE_ID, ORIGIN, 25, () => {
			const channel = new FakeMessageChannel();
			channels.push(channel);
			return channel;
		});

		expect(viewing).toBe(false);
		expect(Date.now() - started).toBeGreaterThanOrEqual(15);
		expect(postMessage).toHaveBeenCalledTimes(1);
		expect(channels[0]?.port1.closed).toBe(true);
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
});
