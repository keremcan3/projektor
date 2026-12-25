import { fireEvent, render, screen, waitFor } from "@testing-library/preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetApiFetchStateForTests } from "../utils/api-client";
import { type FeatureConfig, getFeatureConfig } from "../utils/brand";
import { type BrowserPushSubscription, PUSH_CLEANUP_PENDING_KEY } from "../utils/push";
import NotificationSettings from "./NotificationSettings";

vi.mock("../utils/brand", () => ({
	getFeatureConfig: vi.fn(),
}));

const getFeatureConfigMock = vi.mocked(getFeatureConfig);

const ENABLED_FEATURES: FeatureConfig = {
	realtime: { enabled: false },
	webPush: { enabled: true, publicKey: "AQID" },
};
const DISABLED_FEATURES: FeatureConfig = {
	realtime: { enabled: false },
	webPush: { enabled: false, publicKey: null },
};

interface PushProject {
	id: string;
	key: string;
	name: string;
	enabled: boolean;
}

interface ApiCall {
	method: string;
	url: string;
	body: unknown;
	headers: Record<string, string>;
}

let calls: ApiCall[] = [];
let projects: PushProject[] = [];
let projectsStatus = 200;
let checkOwned = false;
let checkDeliveryPaused: boolean | undefined;
let checkStatus = 200;
let registerStatus = 200;
let removeStatus = 200;
let putStatus = 200;
let failMessage = "boom";

function json(status: number, body: unknown) {
	return Promise.resolve({
		ok: status < 400,
		status,
		json: async () => body,
	});
}

function stubApi() {
	calls = [];
	const fetchMock = vi.fn().mockImplementation((url: unknown, init?: RequestInit) => {
		const target = String(url);
		const method = init?.method ?? "GET";
		const headers = (init?.headers ?? {}) as Record<string, string>;
		const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
		calls.push({ method, url: target, body, headers });

		if (method === "GET" && target === "/api/push/preferences") {
			return json(projectsStatus, projectsStatus < 400 ? { projects } : { error: failMessage });
		}
		if (method === "POST" && target === "/api/push/subscriptions") {
			return json(registerStatus, registerStatus < 400 ? { ok: true } : { error: failMessage });
		}
		if (method === "POST" && target === "/api/push/subscriptions/check") {
			if (checkStatus >= 400) return json(checkStatus, { error: failMessage });
			const body: { owned: boolean; deliveryPaused?: boolean } = { owned: checkOwned };
			if (checkDeliveryPaused !== undefined) body.deliveryPaused = checkDeliveryPaused;
			return json(checkStatus, body);
		}
		if (method === "POST" && target === "/api/push/subscriptions/remove") {
			return json(removeStatus, removeStatus < 400 ? { ok: true } : { error: failMessage });
		}
		if (method === "PUT" && target.startsWith("/api/push/preferences/")) {
			return json(putStatus, putStatus < 400 ? { ok: true } : { error: failMessage });
		}
		return Promise.reject(new Error(`unexpected fetch: ${method} ${target}`));
	});
	vi.stubGlobal("fetch", fetchMock);
	return fetchMock;
}

type FakeSubscription = BrowserPushSubscription & { unsubscribe: ReturnType<typeof vi.fn> };

function keyBuffer(bytes: number[] = [1, 2, 3]): ArrayBuffer {
	return new Uint8Array(bytes).buffer;
}

function makeSubscription(
	options: {
		endpoint?: string;
		expirationTime?: number | null;
		applicationServerKey?: ArrayBuffer | null;
		omitKeyOptions?: boolean;
	} = {}
) {
	const endpoint = options.endpoint ?? "https://push.example/sub/1";
	const applicationServerKey =
		options.applicationServerKey === undefined ? keyBuffer() : options.applicationServerKey;
	const subscription = {
		endpoint,
		expirationTime: options.expirationTime ?? null,
		...(options.omitKeyOptions ? {} : { options: { applicationServerKey } }),
		toJSON: () => ({
			endpoint,
			expirationTime: subscription.expirationTime,
			keys: { p256dh: "p256dh-key", auth: "auth-key" },
		}),
		unsubscribe: vi.fn().mockResolvedValue(true),
	} as FakeSubscription;
	return subscription;
}

function installPushBrowser(
	options: {
		permission?: NotificationPermission;
		existing?: FakeSubscription | null;
		subscribeResult?: FakeSubscription;
		requestResult?: NotificationPermission;
	} = {}
) {
	const existing = options.existing ?? null;
	const subscribeResult = options.subscribeResult ?? makeSubscription();
	const pushManager = {
		getSubscription: vi.fn().mockResolvedValue(existing),
		subscribe: vi.fn().mockResolvedValue(subscribeResult),
	};
	const registration = { pushManager };
	const serviceWorker = {
		ready: Promise.resolve(registration),
		getRegistration: vi.fn().mockResolvedValue(registration),
	};
	Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: serviceWorker });
	vi.stubGlobal("PushManager", function PushManager() {});
	const requestPermission = vi.fn().mockResolvedValue(options.requestResult ?? "granted");
	const NotificationMock = Object.assign(function Notification() {}, {
		permission: options.permission ?? "default",
		requestPermission,
	});
	vi.stubGlobal("Notification", NotificationMock);
	return { pushManager, requestPermission, serviceWorker, subscribeResult };
}

function installUnsupportedBrowser() {
	Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: undefined });
	vi.stubGlobal("PushManager", undefined);
	vi.stubGlobal("Notification", undefined);
}

const originalServiceWorker = Object.getOwnPropertyDescriptor(navigator, "serviceWorker");
const originalUserAgent = Object.getOwnPropertyDescriptor(navigator, "userAgent");

beforeEach(() => {
	__resetApiFetchStateForTests();
	projects = [];
	projectsStatus = 200;
	checkOwned = false;
	checkDeliveryPaused = undefined;
	checkStatus = 200;
	registerStatus = 200;
	removeStatus = 200;
	putStatus = 200;
	failMessage = "boom";
	localStorage.clear();
	getFeatureConfigMock.mockReset();
	getFeatureConfigMock.mockResolvedValue(ENABLED_FEATURES);
	stubApi();
	installPushBrowser();
});

afterEach(() => {
	vi.clearAllMocks();
	if (originalServiceWorker) {
		Object.defineProperty(navigator, "serviceWorker", originalServiceWorker);
	} else {
		delete (navigator as unknown as Record<string, unknown>).serviceWorker;
	}
	if (originalUserAgent) {
		Object.defineProperty(navigator, "userAgent", originalUserAgent);
	} else {
		delete (navigator as unknown as Record<string, unknown>).userAgent;
	}
});

function renderSettings() {
	return render(<NotificationSettings workspaceSlug="ws" />);
}

describe("NotificationSettings — explicit opt-in and device states", () => {
	it("does not request permission on mount; clicking Enable asks, subscribes with the VAPID key and registers the device", async () => {
		const newSubscription = makeSubscription();
		const { pushManager, requestPermission } = installPushBrowser({
			permission: "default",
			existing: null,
			subscribeResult: newSubscription,
			requestResult: "granted",
		});
		renderSettings();

		const enable = await screen.findByRole("button", { name: "Enable notifications" });
		expect(requestPermission).not.toHaveBeenCalled();
		expect(pushManager.subscribe).not.toHaveBeenCalled();

		fireEvent.click(enable);

		expect(await screen.findByText("Notifications are enabled on this device.")).toBeTruthy();
		expect(requestPermission).toHaveBeenCalledTimes(1);
		expect(pushManager.subscribe).toHaveBeenCalledTimes(1);
		const options = pushManager.subscribe.mock.calls[0]?.[0] as {
			userVisibleOnly: boolean;
			applicationServerKey: Uint8Array;
		};
		expect(options.userVisibleOnly).toBe(true);
		expect([...options.applicationServerKey]).toEqual([1, 2, 3]);

		const register = calls.find(
			(call) => call.method === "POST" && call.url === "/api/push/subscriptions"
		);
		expect(register).toBeTruthy();
		expect(register?.body).toEqual({
			endpoint: "https://push.example/sub/1",
			expirationTime: null,
			keys: { p256dh: "p256dh-key", auth: "auth-key" },
		});
		expect(register?.headers["X-Workspace-Slug"]).toBe("ws");
		// No server/user/device id is stored in browser storage.
		expect(localStorage.length).toBe(0);
	});

	it("stays off and shows the blocked state when permission is denied after the click", async () => {
		const { pushManager, requestPermission } = installPushBrowser({
			permission: "default",
			requestResult: "denied",
		});
		renderSettings();
		fireEvent.click(await screen.findByRole("button", { name: "Enable notifications" }));

		expect(await screen.findByText(/blocked in your browser settings for this site/i)).toBeTruthy();
		expect(requestPermission).toHaveBeenCalledTimes(1);
		expect(pushManager.subscribe).not.toHaveBeenCalled();
		expect(
			calls.some((call) => call.method === "POST" && call.url === "/api/push/subscriptions")
		).toBe(false);
		expect(screen.queryByRole("button", { name: "Enable notifications" })).toBeNull();
	});

	it("shows the blocked explanation without an enable button when permission was already denied", async () => {
		installPushBrowser({ permission: "denied" });
		renderSettings();
		expect(await screen.findByText(/blocked in your browser settings for this site/i)).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Enable notifications" })).toBeNull();
	});

	it("explains the missing browser APIs without asking for permission", async () => {
		installUnsupportedBrowser();
		renderSettings();
		expect(await screen.findByText("Notifications are not supported in this browser")).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Enable notifications" })).toBeNull();
	});

	it("explains the iOS/iPadOS Home Screen requirement instead of failing silently", async () => {
		Object.defineProperty(navigator, "userAgent", {
			configurable: true,
			value: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15",
		});
		const { requestPermission } = installPushBrowser({ permission: "default" });
		renderSettings();
		expect(await screen.findByText("Add to Home Screen to enable notifications")).toBeTruthy();
		expect(requestPermission).not.toHaveBeenCalled();
		expect(screen.queryByRole("button", { name: "Enable notifications" })).toBeNull();
	});

	it("shows the disabled state and hides the controls when the server feature is off", async () => {
		getFeatureConfigMock.mockResolvedValue(DISABLED_FEATURES);
		const { requestPermission } = installPushBrowser({ permission: "default" });
		renderSettings();
		expect(await screen.findByText("Notifications are not enabled on this server")).toBeTruthy();
		expect(requestPermission).not.toHaveBeenCalled();
		expect(screen.queryByRole("button", { name: "Enable notifications" })).toBeNull();
		expect(screen.queryByRole("switch")).toBeNull();
	});

	it("explains that notifications are per workspace site and each origin needs its own subscription", async () => {
		renderSettings();
		expect(await screen.findByText("Notifications are off on this device.")).toBeTruthy();
		expect(screen.getByText(/Notifications are per workspace site/i)).toBeTruthy();
		expect(
			screen.getByText(/enable notifications separately on every workspace site/i)
		).toBeTruthy();
	});

	it("handles an expired browser subscription by unsubscribing it and asking to enable again", async () => {
		const expired = makeSubscription({ expirationTime: Date.now() - 60_000 });
		installPushBrowser({ permission: "granted", existing: expired });
		renderSettings();

		expect(await screen.findByText(/Your notification subscription expired/i)).toBeTruthy();
		expect(screen.getByText("Notifications are off on this device.")).toBeTruthy();
		expect(expired.unsubscribe).toHaveBeenCalledTimes(1);
		expect(calls.some((call) => call.url === "/api/push/subscriptions/check")).toBe(false);
	});

	it("unsubscribes a stale subscription the signed-in account does not own", async () => {
		const stale = makeSubscription();
		installPushBrowser({ permission: "granted", existing: stale });
		checkOwned = false;
		renderSettings();

		expect(await screen.findByText(/is no longer connected to your account/i)).toBeTruthy();
		expect(stale.unsubscribe).toHaveBeenCalledTimes(1);
		expect(screen.getByText("Notifications are off on this device.")).toBeTruthy();
	});

	it("unsubscribes the browser subscription when the ownership check fails", async () => {
		const stale = makeSubscription();
		installPushBrowser({ permission: "granted", existing: stale });
		checkStatus = 500;
		renderSettings();

		expect(
			await screen.findByText(/Could not verify this device's notification subscription/i)
		).toBeTruthy();
		expect(stale.unsubscribe).toHaveBeenCalledTimes(1);
		expect(screen.getByText("Notifications are off on this device.")).toBeTruthy();
		expect(localStorage.length).toBe(0);
	});

	it("shows the enabled state for an owned subscription and removes it on Turn off", async () => {
		const owned = makeSubscription();
		installPushBrowser({ permission: "granted", existing: owned });
		checkOwned = true;
		renderSettings();

		expect(await screen.findByText("Notifications are enabled on this device.")).toBeTruthy();
		const check = calls.find((call) => call.url === "/api/push/subscriptions/check");
		expect(check?.body).toEqual({ endpoint: owned.endpoint });

		fireEvent.click(screen.getByRole("button", { name: "Turn off notifications" }));

		expect(await screen.findByText("Notifications are off on this device.")).toBeTruthy();
		expect(owned.unsubscribe).toHaveBeenCalledTimes(1);
		const remove = calls.find(
			(call) => call.method === "POST" && call.url === "/api/push/subscriptions/remove"
		);
		expect(remove?.body).toEqual({ endpoint: owned.endpoint });
		expect(remove?.headers["X-Workspace-Slug"]).toBe("ws");
	});

	it("still unsubscribes this device when the server removal fails", async () => {
		const owned = makeSubscription();
		installPushBrowser({ permission: "granted", existing: owned });
		checkOwned = true;
		removeStatus = 500;
		renderSettings();
		await screen.findByText("Notifications are enabled on this device.");

		fireEvent.click(screen.getByRole("button", { name: "Turn off notifications" }));

		expect(await screen.findByRole("alert")).toBeTruthy();
		expect(screen.getByText("Notifications are off on this device.")).toBeTruthy();
		expect(owned.unsubscribe).toHaveBeenCalledTimes(1);
	});

	it("shows the register error and keeps notifications off when the server rejects the device", async () => {
		const candidate = makeSubscription();
		installPushBrowser({
			permission: "granted",
			existing: null,
			subscribeResult: candidate,
		});
		registerStatus = 500;
		renderSettings();
		fireEvent.click(await screen.findByRole("button", { name: "Enable notifications" }));

		expect(await screen.findByRole("alert")).toBeTruthy();
		expect(screen.getByText("Notifications are off on this device.")).toBeTruthy();
		expect(candidate.unsubscribe).not.toHaveBeenCalled();
	});

	it("unsubscribes the active browser subscription when registration conflicts (409)", async () => {
		const candidate = makeSubscription();
		installPushBrowser({
			permission: "granted",
			existing: null,
			subscribeResult: candidate,
		});
		registerStatus = 409;
		failMessage = "This push subscription is already registered to another user";
		renderSettings();
		fireEvent.click(await screen.findByRole("button", { name: "Enable notifications" }));

		const alert = await screen.findByRole("alert");
		expect(alert.textContent).toContain("already registered to another user");
		expect(candidate.unsubscribe).toHaveBeenCalledTimes(1);
		expect(screen.getByText("Notifications are off on this device.")).toBeTruthy();
		expect(screen.getByRole("button", { name: "Enable notifications" })).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Turn off notifications" })).toBeNull();
		expect(localStorage.length).toBe(0);
	});

	it("shows a signed-in-only message when the preferences API rejects the session", async () => {
		projectsStatus = 403;
		const { requestPermission } = installPushBrowser({ permission: "default" });
		renderSettings();
		expect(await screen.findByText(/Signed-in people only/i)).toBeTruthy();
		expect(requestPermission).not.toHaveBeenCalled();
		expect(screen.queryByRole("button", { name: "Enable notifications" })).toBeNull();
	});

	it("treats a 401 as signed out rather than starting a reload loop", async () => {
		projectsStatus = 401;
		installPushBrowser({ permission: "default" });
		renderSettings();
		expect(await screen.findByText(/Signed-in people only/i)).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Enable notifications" })).toBeNull();
	});
});

describe("NotificationSettings — VAPID key rotation", () => {
	it("preserves an existing subscription when the browser key matches the current public key", async () => {
		const existing = makeSubscription();
		const { pushManager } = installPushBrowser({ permission: "granted", existing });
		checkOwned = true;
		renderSettings();

		expect(await screen.findByText("Notifications are enabled on this device.")).toBeTruthy();
		expect(existing.unsubscribe).not.toHaveBeenCalled();
		expect(pushManager.subscribe).not.toHaveBeenCalled();
		expect(
			calls.some((call) => call.method === "POST" && call.url === "/api/push/subscriptions")
		).toBe(false);
		expect(calls.some((call) => call.url === "/api/push/subscriptions/remove")).toBe(false);
	});

	it("marks a mismatched subscription as needing re-enable without cleaning it up automatically", async () => {
		const existing = makeSubscription({ applicationServerKey: keyBuffer([9, 9, 9]) });
		const { pushManager } = installPushBrowser({ permission: "granted", existing });
		checkOwned = true;
		renderSettings();

		expect(
			await screen.findByText(/Notifications must be re-enabled on this device/i)
		).toBeTruthy();
		expect(screen.getByRole("button", { name: "Re-enable notifications" })).toBeTruthy();
		expect(existing.unsubscribe).not.toHaveBeenCalled();
		expect(pushManager.subscribe).not.toHaveBeenCalled();
		expect(calls.some((call) => call.url === "/api/push/subscriptions/remove")).toBe(false);
		expect(
			calls.some((call) => call.method === "POST" && call.url === "/api/push/subscriptions")
		).toBe(false);
	});

	it("replaces a mismatched subscription on explicit re-enable with the current key, one registration", async () => {
		const oldSubscription = makeSubscription({
			endpoint: "https://push.example/old",
			applicationServerKey: keyBuffer([9, 9, 9]),
		});
		const newSubscription = makeSubscription({ endpoint: "https://push.example/new" });
		const { pushManager } = installPushBrowser({
			permission: "granted",
			existing: oldSubscription,
			subscribeResult: newSubscription,
		});
		checkOwned = true;
		pushManager.getSubscription.mockResolvedValueOnce(oldSubscription).mockResolvedValue(null);
		renderSettings();
		await screen.findByText(/Notifications must be re-enabled on this device/i);

		fireEvent.click(screen.getByRole("button", { name: "Re-enable notifications" }));

		expect(await screen.findByText("Notifications are enabled on this device.")).toBeTruthy();
		expect(oldSubscription.unsubscribe).toHaveBeenCalledTimes(1);
		expect(pushManager.subscribe).toHaveBeenCalledTimes(1);
		const subscribeOptions = pushManager.subscribe.mock.calls[0]?.[0] as {
			userVisibleOnly: boolean;
			applicationServerKey: Uint8Array;
		};
		expect(subscribeOptions.userVisibleOnly).toBe(true);
		expect([...subscribeOptions.applicationServerKey]).toEqual([1, 2, 3]);
		const remove = calls.find(
			(call) => call.method === "POST" && call.url === "/api/push/subscriptions/remove"
		);
		expect(remove?.body).toEqual({ endpoint: oldSubscription.endpoint });
		const registrations = calls.filter(
			(call) => call.method === "POST" && call.url === "/api/push/subscriptions"
		);
		expect(registrations).toHaveLength(1);
		expect((registrations[0]?.body as { endpoint?: string })?.endpoint).toBe(
			newSubscription.endpoint
		);
	});

	it("treats missing applicationServerKey metadata as needing re-enable", async () => {
		for (const options of [{ omitKeyOptions: true }, { applicationServerKey: null }]) {
			const existing = makeSubscription(options);
			installPushBrowser({ permission: "granted", existing });
			checkOwned = true;
			const view = renderSettings();
			expect(
				await screen.findByText(/Notifications must be re-enabled on this device/i)
			).toBeTruthy();
			expect(existing.unsubscribe).not.toHaveBeenCalled();
			view.unmount();
		}
	});
});

describe("NotificationSettings — paused delivery (finding 5)", () => {
	it("shows a paused state and resume action for an owned matching subscription", async () => {
		const existing = makeSubscription();
		const { pushManager } = installPushBrowser({ permission: "granted", existing });
		checkOwned = true;
		checkDeliveryPaused = true;
		renderSettings();

		expect(await screen.findByText("Notifications are paused on this device.")).toBeTruthy();
		expect(screen.getByRole("button", { name: "Resume notifications" })).toBeTruthy();
		expect(screen.getByRole("button", { name: "Turn off notifications" })).toBeTruthy();
		expect(screen.queryByText("Notifications are enabled on this device.")).toBeNull();
		expect(existing.unsubscribe).not.toHaveBeenCalled();
		expect(pushManager.subscribe).not.toHaveBeenCalled();
		expect(
			calls.some((call) => call.method === "POST" && call.url === "/api/push/subscriptions")
		).toBe(false);
		expect(document.body.textContent).not.toContain(existing.endpoint);
	});

	it("re-registers the existing endpoint with current keys on Resume and becomes active", async () => {
		const existing = makeSubscription();
		const { pushManager } = installPushBrowser({ permission: "granted", existing });
		checkOwned = true;
		checkDeliveryPaused = true;
		renderSettings();
		await screen.findByText("Notifications are paused on this device.");

		fireEvent.click(screen.getByRole("button", { name: "Resume notifications" }));

		expect(await screen.findByText("Notifications are enabled on this device.")).toBeTruthy();
		expect(screen.queryByText("Notifications are paused on this device.")).toBeNull();
		expect(screen.queryByRole("button", { name: "Resume notifications" })).toBeNull();
		expect(screen.getByRole("button", { name: "Turn off notifications" })).toBeTruthy();
		expect(pushManager.subscribe).not.toHaveBeenCalled();
		expect(existing.unsubscribe).not.toHaveBeenCalled();
		expect(calls.some((call) => call.url === "/api/push/subscriptions/remove")).toBe(false);
		const registrations = calls.filter(
			(call) => call.method === "POST" && call.url === "/api/push/subscriptions"
		);
		expect(registrations).toHaveLength(1);
		expect(registrations[0]?.body).toEqual({
			endpoint: existing.endpoint,
			expirationTime: null,
			keys: { p256dh: "p256dh-key", auth: "auth-key" },
		});
		expect(registrations[0]?.headers["X-Workspace-Slug"]).toBe("ws");
	});

	it("stays enabled with no paused copy when deliveryPaused is false", async () => {
		const existing = makeSubscription();
		installPushBrowser({ permission: "granted", existing });
		checkOwned = true;
		checkDeliveryPaused = false;
		renderSettings();

		expect(await screen.findByText("Notifications are enabled on this device.")).toBeTruthy();
		expect(screen.queryByText(/paused/i)).toBeNull();
		expect(screen.queryByRole("button", { name: "Resume notifications" })).toBeNull();
	});

	it("treats a legacy check response without deliveryPaused as not paused", async () => {
		const existing = makeSubscription();
		installPushBrowser({ permission: "granted", existing });
		checkOwned = true;
		checkDeliveryPaused = undefined;
		renderSettings();

		expect(await screen.findByText("Notifications are enabled on this device.")).toBeTruthy();
		expect(screen.queryByText(/paused/i)).toBeNull();
	});

	it("keeps the key-mismatch state ahead of a paused flag", async () => {
		const existing = makeSubscription({ applicationServerKey: keyBuffer([9, 9, 9]) });
		installPushBrowser({ permission: "granted", existing });
		checkOwned = true;
		checkDeliveryPaused = true;
		renderSettings();

		expect(
			await screen.findByText(/Notifications must be re-enabled on this device/i)
		).toBeTruthy();
		expect(screen.queryByText(/paused/i)).toBeNull();
		expect(screen.queryByRole("button", { name: "Resume notifications" })).toBeNull();
		expect(screen.getByRole("button", { name: "Re-enable notifications" })).toBeTruthy();
	});
});

describe("NotificationSettings — cleanup failure recovery", () => {
	it("shows guidance and records a pending marker when a subscription cannot be unsubscribed", async () => {
		const stale = makeSubscription();
		stale.unsubscribe.mockResolvedValue(false);
		installPushBrowser({ permission: "granted", existing: stale });
		checkStatus = 500;
		renderSettings();

		expect(await screen.findByText(/could not be turned off on this browser/i)).toBeTruthy();
		expect(stale.unsubscribe).toHaveBeenCalledTimes(1);
		expect(localStorage.getItem(PUSH_CLEANUP_PENDING_KEY)).toBe("1");
		expect(screen.getByText("Notifications are off on this device.")).toBeTruthy();
	});

	it("retries a pending cleanup on load and clears the marker", async () => {
		localStorage.setItem(PUSH_CLEANUP_PENDING_KEY, "1");
		const oldSubscription = makeSubscription({ endpoint: "https://push.example/old" });
		const { pushManager } = installPushBrowser({
			permission: "granted",
			existing: oldSubscription,
		});
		pushManager.getSubscription.mockResolvedValueOnce(oldSubscription).mockResolvedValue(null);
		renderSettings();

		expect(await screen.findByText("Notifications are off on this device.")).toBeTruthy();
		await waitFor(() => expect(localStorage.getItem(PUSH_CLEANUP_PENDING_KEY)).toBeNull());
		expect(oldSubscription.unsubscribe).toHaveBeenCalledTimes(1);
		expect(calls.some((call) => call.url === "/api/push/subscriptions/check")).toBe(false);
	});

	it("does not claim an old browser subscription after a failed cleanup on Enable", async () => {
		const oldSubscription = makeSubscription({ endpoint: "https://push.example/old" });
		oldSubscription.unsubscribe.mockResolvedValueOnce(false).mockResolvedValue(true);
		const newSubscription = makeSubscription({ endpoint: "https://push.example/new" });
		const { pushManager } = installPushBrowser({
			permission: "granted",
			existing: oldSubscription,
			subscribeResult: newSubscription,
		});
		checkOwned = false;
		pushManager.getSubscription
			.mockResolvedValueOnce(oldSubscription)
			.mockResolvedValueOnce(oldSubscription)
			.mockResolvedValueOnce(null);
		renderSettings();

		expect(await screen.findByText(/could not be turned off on this browser/i)).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "Enable notifications" }));

		expect(await screen.findByText("Notifications are enabled on this device.")).toBeTruthy();
		expect(oldSubscription.unsubscribe).toHaveBeenCalledTimes(2);
		expect(pushManager.subscribe).toHaveBeenCalledTimes(1);
		const registrations = calls.filter(
			(call) => call.method === "POST" && call.url === "/api/push/subscriptions"
		);
		expect(registrations).toHaveLength(1);
		expect((registrations[0]?.body as { endpoint?: string })?.endpoint).toBe(
			newSubscription.endpoint
		);
		expect(JSON.stringify(registrations[0]?.body)).not.toContain(oldSubscription.endpoint);
		expect(localStorage.getItem(PUSH_CLEANUP_PENDING_KEY)).toBeNull();
	});
});

describe("NotificationSettings — project preferences", () => {
	beforeEach(() => {
		projects = [
			{ id: "p1", key: "PROJ", name: "Alpha", enabled: true },
			{ id: "p2", key: "OPS", name: "Beta", enabled: false },
		];
		installPushBrowser({ permission: "granted", existing: makeSubscription() });
		checkOwned = true;
	});

	it("lists visible projects with their saved switches and sends the exact PUT body on toggle", async () => {
		renderSettings();
		expect(
			await screen.findByText(/Choose which projects in this workspace can send you notifications/i)
		).toBeTruthy();
		expect(
			screen.getByText(/apply to every device where you enable notifications for this workspace/i)
		).toBeTruthy();
		const alpha = (await screen.findByRole("switch", {
			name: "PROJ · Alpha",
		})) as HTMLButtonElement;
		expect(alpha.getAttribute("aria-checked")).toBe("true");
		const beta = screen.getByRole("switch", { name: "OPS · Beta" });
		expect(beta.getAttribute("aria-checked")).toBe("false");

		fireEvent.click(alpha);

		await waitFor(() => {
			const put = calls.find(
				(call) => call.method === "PUT" && call.url === "/api/push/preferences/p1"
			);
			expect(put?.body).toEqual({ enabled: false });
			expect(put?.headers["X-Workspace-Slug"]).toBe("ws");
		});
		await waitFor(() => expect(alpha.getAttribute("aria-checked")).toBe("false"));
	});

	it("reverts the switch and shows the error when saving a preference fails", async () => {
		putStatus = 500;
		renderSettings();
		const alpha = (await screen.findByRole("switch", {
			name: "PROJ · Alpha",
		})) as HTMLButtonElement;

		fireEvent.click(alpha);

		expect(await screen.findByRole("alert")).toBeTruthy();
		await waitFor(() => expect(alpha.getAttribute("aria-checked")).toBe("true"));
	});

	it("shows the load error instead of an empty project list when preferences fail", async () => {
		projectsStatus = 500;
		renderSettings();
		expect(await screen.findByRole("alert")).toBeTruthy();
		expect(screen.queryByText("You do not have access to any projects yet.")).toBeNull();
	});

	it("says so when the person can see no projects", async () => {
		projects = [];
		renderSettings();
		expect(await screen.findByText("You do not have access to any projects yet.")).toBeTruthy();
	});
});
