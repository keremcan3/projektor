import { useEffect, useState } from "preact/hooks";
import { ApiError, apiFetch } from "../utils/api-client";
import { type FeatureConfig, getFeatureConfig } from "../utils/brand";
import {
	type BrowserPushSubscription,
	cleanupBrowserPushSubscription,
	detectPushSupport,
	getExistingPushSubscription,
	isPushCleanupPending,
	isPushSubscriptionExpired,
	PUSH_CLEANUP_GUIDANCE,
	PUSH_PREFERENCES_PATH,
	PUSH_SUBSCRIPTIONS_CHECK_PATH,
	PUSH_SUBSCRIPTIONS_PATH,
	PUSH_SUBSCRIPTIONS_REMOVE_PATH,
	type PushSupportState,
	pushProjectPreferencePath,
	pushSubscriptionBody,
	pushSubscriptionKeyState,
	readNotificationPermission,
	requestNotificationPermission,
	retryPendingPushCleanup,
	subscribeBrowserPush,
	unsubscribePushAndTrackCleanup,
} from "../utils/push";
import { resolveWorkspaceSlug } from "../utils/workspace";
import { Button } from "./ui/Button";
import { Card } from "./ui/Card";
import { FormError } from "./ui/FormError";
import { Loading } from "./ui/Loading";
import { Switch } from "./ui/Switch";

export interface NotificationSettingsProps {
	workspaceSlug?: string;
}

interface PushProject {
	id: string;
	key: string;
	name: string;
	enabled: boolean;
}

interface PreferencesResponse {
	projects?: unknown;
}

interface CheckResponse {
	owned?: unknown;
	deliveryPaused?: unknown;
}

const DEFAULT_FEATURE_CONFIG: FeatureConfig = {
	realtime: { enabled: false },
	webPush: { enabled: false, publicKey: null },
};

function apiErrorMessage(err: unknown): string {
	if (err instanceof ApiError && err.detail && err.detail !== String(err.status)) return err.detail;
	return err instanceof Error ? err.message : String(err);
}

// `on401: "throw"` makes apiFetch surface a 401 as a plain Error (`... failed: 401`);
// 403 arrives as an ApiError. Both mean this page has no signed-in human session.
function isAuthFailure(err: unknown): boolean {
	if (err instanceof ApiError) return err.status === 401 || err.status === 403;
	return err instanceof Error && /failed: 401$/.test(err.message);
}

function normalizeProjects(value: unknown): PushProject[] {
	if (!Array.isArray(value)) return [];
	const projects: PushProject[] = [];
	for (const item of value) {
		if (typeof item !== "object" || item === null) continue;
		const record = item as Record<string, unknown>;
		if (
			typeof record.id !== "string" ||
			typeof record.key !== "string" ||
			typeof record.name !== "string"
		) {
			continue;
		}
		projects.push({
			id: record.id,
			key: record.key,
			name: record.name,
			enabled: record.enabled === true,
		});
	}
	return projects;
}

/**
 * Person-facing Web Push settings (#613).
 *
 * Permission is only requested after a click on "Enable notifications". The VAPID public
 * key and feature flag come from the cached /api/config/brand response via
 * getFeatureConfig(), never from browser storage. Device and project preferences live on
 * the server; the only localStorage value this feature may set is a non-identifying
 * pending-cleanup flag (see utils/push.ts), retried on later loads.
 */
export default function NotificationSettings({
	workspaceSlug: propWorkspaceSlug,
}: NotificationSettingsProps) {
	const workspaceSlug = resolveWorkspaceSlug(propWorkspaceSlug);
	const [loading, setLoading] = useState(true);
	const [feature, setFeature] = useState<FeatureConfig | null>(null);
	const [support, setSupport] = useState<PushSupportState>("unsupported");
	const [permission, setPermission] = useState<NotificationPermission | null>(null);
	const [projects, setProjects] = useState<PushProject[]>([]);
	const [projectsUnavailable, setProjectsUnavailable] = useState(false);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [notice, setNotice] = useState<string | null>(null);
	const [subscription, setSubscription] = useState<BrowserPushSubscription | null>(null);
	const [subscribed, setSubscribed] = useState(false);
	const [deliveryPaused, setDeliveryPaused] = useState(false);
	const [keyMismatch, setKeyMismatch] = useState(false);
	const [cleanupWarning, setCleanupWarning] = useState(false);
	const [busy, setBusy] = useState<"enable" | "disable" | null>(null);
	const [togglingProjectId, setTogglingProjectId] = useState<string | null>(null);

	useEffect(() => {
		let cancelled = false;
		setLoading(true);
		setLoadError(null);
		setError(null);
		setNotice(null);
		setProjectsUnavailable(false);
		setSubscription(null);
		setSubscribed(false);
		setDeliveryPaused(false);
		setKeyMismatch(false);
		setCleanupWarning(false);

		(async () => {
			const supportState = detectPushSupport();
			const initialPermission = supportState === "supported" ? readNotificationPermission() : null;

			let featureConfig: FeatureConfig;
			try {
				featureConfig = await getFeatureConfig();
			} catch {
				featureConfig = DEFAULT_FEATURE_CONFIG;
			}

			let projectList: PushProject[] = [];
			let rejected = false;
			let preferencesError: string | null = null;
			try {
				const prefs = await apiFetch<PreferencesResponse>(PUSH_PREFERENCES_PATH, {
					workspaceSlug,
					on401: "throw",
				});
				projectList = normalizeProjects(prefs?.projects);
			} catch (err) {
				if (isAuthFailure(err)) {
					rejected = true;
				} else {
					preferencesError = apiErrorMessage(err);
				}
			}

			let existing: BrowserPushSubscription | null = null;
			let isSubscribed = false;
			let isPaused = false;
			let needsReenable = false;
			let cleanupNotice: string | null = null;
			const retryOutcome = await retryPendingPushCleanup().catch(() => "failed" as const);
			let cleanupOk = retryOutcome !== "failed";
			const canHaveDevice =
				!rejected && featureConfig.webPush.enabled && supportState === "supported";

			if (canHaveDevice) {
				existing = await getExistingPushSubscription();
				if (existing) {
					if (initialPermission !== "granted") {
						// The browser will not show notifications without permission; an old
						// subscription cannot be used, so drop it on this device.
						cleanupOk = await unsubscribePushAndTrackCleanup(existing);
						existing = null;
					} else if (isPushSubscriptionExpired(existing)) {
						cleanupOk = await unsubscribePushAndTrackCleanup(existing);
						existing = null;
						cleanupNotice =
							"Your notification subscription expired. Enable notifications again to keep receiving them.";
					} else {
						try {
							const check = await apiFetch<CheckResponse>(PUSH_SUBSCRIPTIONS_CHECK_PATH, {
								method: "POST",
								workspaceSlug,
								body: { endpoint: existing.endpoint },
								on401: "throw",
							});
							if (check?.owned === true) {
								const keyState = featureConfig.webPush.publicKey
									? pushSubscriptionKeyState(existing, featureConfig.webPush.publicKey)
									: "unknown";
								if (keyState === "match") {
									isSubscribed = true;
									isPaused = check?.deliveryPaused === true;
								} else {
									needsReenable = true;
								}
							} else {
								// This browser's subscription belongs to a different account (or the
								// server has no record): never silently inherit it on an account switch.
								cleanupOk = await unsubscribePushAndTrackCleanup(existing);
								existing = null;
								cleanupNotice =
									"This device's notification subscription is no longer connected to your account. Enable notifications again to resume.";
							}
						} catch (err) {
							// Fail closed: if we cannot verify ownership, stop this browser from
							// delivering the previous account's pushes instead of merely hiding it.
							if (existing) cleanupOk = await unsubscribePushAndTrackCleanup(existing);
							cleanupNotice = `Could not verify this device's notification subscription: ${apiErrorMessage(err)}`;
							existing = null;
						}
					}
				}
			}

			if (cancelled) return;
			setSupport(supportState);
			setPermission(initialPermission);
			setFeature(featureConfig);
			setProjects(projectList);
			setProjectsUnavailable(rejected);
			setSubscription(existing);
			setSubscribed(isSubscribed);
			setDeliveryPaused(isPaused);
			setKeyMismatch(needsReenable);
			setCleanupWarning(!cleanupOk || isPushCleanupPending());
			setNotice(cleanupNotice);
			setLoadError(preferencesError);
			setLoading(false);
		})().catch((err) => {
			if (cancelled) return;
			setLoadError(apiErrorMessage(err));
			setLoading(false);
		});

		return () => {
			cancelled = true;
		};
	}, [workspaceSlug]);

	async function handleEnable() {
		if (!feature?.webPush.enabled || !feature.webPush.publicKey) {
			setError("Notifications are not enabled on this server.");
			return;
		}
		setBusy("enable");
		setError(null);
		setNotice(null);
		let active: BrowserPushSubscription | null = null;
		try {
			let currentPermission = readNotificationPermission() ?? "default";
			if (currentPermission === "default") {
				currentPermission = await requestNotificationPermission();
			}
			setPermission(currentPermission);
			if (currentPermission === "denied") {
				return;
			}
			if (currentPermission !== "granted") {
				setNotice(
					"Notification permission was not granted. Enable notifications when you are ready."
				);
				return;
			}

			const needsCleanup = cleanupWarning || isPushCleanupPending();
			if (needsCleanup) {
				// A previous cleanup failed; retry it before creating or reusing a device.
				const cleanup = await cleanupBrowserPushSubscription();
				if (cleanup === "failed") {
					setCleanupWarning(true);
					return;
				}
				setCleanupWarning(false);
				setSubscription(null);
			}

			let existing = needsCleanup ? null : (subscription ?? (await getExistingPushSubscription()));
			if (existing) {
				const keyState = pushSubscriptionKeyState(existing, feature.webPush.publicKey);
				if (keyState !== "match" || isPushSubscriptionExpired(existing)) {
					if (keyState !== "match") {
						// Explicit recovery after a VAPID rotation: remove the old server row, then
						// unsubscribe the old browser subscription before subscribing with the
						// current key below.
						try {
							await apiFetch(PUSH_SUBSCRIPTIONS_REMOVE_PATH, {
								method: "POST",
								workspaceSlug,
								body: { endpoint: existing.endpoint },
								on401: "throw",
							});
						} catch {}
					}
					const cleaned = await unsubscribePushAndTrackCleanup(existing);
					if (!cleaned) {
						setCleanupWarning(true);
						return;
					}
					setCleanupWarning(false);
					setSubscription(null);
					setKeyMismatch(false);
					existing = null;
				}
			}
			active = existing ?? (await subscribeBrowserPush(feature.webPush.publicKey));
			const body = pushSubscriptionBody(active);
			if (!body) throw new Error("Could not read the browser's push subscription keys.");
			await apiFetch(PUSH_SUBSCRIPTIONS_PATH, {
				method: "POST",
				workspaceSlug,
				body,
				on401: "throw",
			});
			setSubscription(active);
			setSubscribed(true);
			setDeliveryPaused(false);
			setKeyMismatch(false);
			setCleanupWarning(false);
		} catch (err) {
			const current = readNotificationPermission();
			if (current === "denied") setPermission("denied");
			if (err instanceof ApiError && err.status === 409) {
				// Another account's server row still owns this endpoint. Drop the browser
				// subscription too, so that row cannot keep delivering to this browser.
				if (active) {
					const cleaned = await unsubscribePushAndTrackCleanup(active);
					if (!cleaned) setCleanupWarning(true);
				}
				setSubscription(null);
				setSubscribed(false);
				setDeliveryPaused(false);
			}
			setError(apiErrorMessage(err));
		} finally {
			setBusy(null);
		}
	}

	async function handleDisable() {
		setBusy("disable");
		setError(null);
		setNotice(null);
		try {
			const active = subscription ?? (await getExistingPushSubscription());
			let removeError: unknown = null;
			if (active) {
				try {
					await apiFetch(PUSH_SUBSCRIPTIONS_REMOVE_PATH, {
						method: "POST",
						workspaceSlug,
						body: { endpoint: active.endpoint },
						on401: "throw",
					});
				} catch (err) {
					removeError = err;
				}
				const cleaned = await unsubscribePushAndTrackCleanup(active);
				setCleanupWarning(!cleaned);
			}
			setSubscription(null);
			setSubscribed(false);
			setDeliveryPaused(false);
			if (removeError) throw removeError;
		} catch (err) {
			setError(apiErrorMessage(err));
		} finally {
			setBusy(null);
		}
	}

	async function handleToggleProject(project: PushProject, next: boolean) {
		if (togglingProjectId) return;
		setTogglingProjectId(project.id);
		setError(null);
		setProjects((prev) =>
			prev.map((item) => (item.id === project.id ? { ...item, enabled: next } : item))
		);
		try {
			await apiFetch(pushProjectPreferencePath(project.id), {
				method: "PUT",
				workspaceSlug,
				body: { enabled: next },
				on401: "throw",
			});
		} catch (err) {
			setProjects((prev) =>
				prev.map((item) => (item.id === project.id ? { ...item, enabled: project.enabled } : item))
			);
			setError(apiErrorMessage(err));
		} finally {
			setTogglingProjectId(null);
		}
	}

	if (loading) return <Loading text="Loading notification settings…" />;

	if (projectsUnavailable) {
		return (
			<div class="p-4 bg-surface border border-border rounded-md text-text-muted">
				<strong>Signed-in people only.</strong> Notifications belong to your account, so the shared
				read-only viewer cannot enable them.{" "}
				<a href="/auth/login" class="text-text-base">
					Log in
				</a>{" "}
				to manage notification settings.
			</div>
		);
	}

	const featureUnavailable = !feature?.webPush.enabled || !feature.webPush.publicKey;
	const supported = support === "supported";
	const permissionDenied = permission === "denied";

	return (
		<div class="flex flex-col gap-6" data-testid="notification-settings">
			{loadError && <FormError>Failed to load notification preferences: {loadError}</FormError>}
			{cleanupWarning && (
				<p
					role="status"
					class="m-0 rounded-md border border-border bg-surface p-3 text-sm text-danger-text"
				>
					{PUSH_CLEANUP_GUIDANCE}
				</p>
			)}

			{support === "ios-needs-install" && (
				<Card>
					<h2 class="section-title m-0">Add to Home Screen to enable notifications</h2>
					<p class="m-0 text-sm text-text-muted">
						On iOS and iPadOS, web push notifications only work after Projektor is added to the Home
						Screen. Open the browser's Share menu, choose Add to Home Screen, then open Projektor
						from its icon and return to this page.
					</p>
				</Card>
			)}

			{support === "unsupported" && (
				<Card>
					<h2 class="section-title m-0">Notifications are not supported in this browser</h2>
					<p class="m-0 text-sm text-text-muted">
						This browser does not expose Web Push, so notifications cannot be enabled here. The rest
						of the app keeps working as usual.
					</p>
				</Card>
			)}

			{featureUnavailable && (
				<Card>
					<h2 class="section-title m-0">Notifications are not enabled on this server</h2>
					<p class="m-0 text-sm text-text-muted">
						An administrator can turn them on by configuring VAPID keys for this deployment. Nothing
						else changes while they are off.
					</p>
				</Card>
			)}

			{supported && !featureUnavailable && (
				<Card>
					<h2 class="section-title m-0">This device</h2>
					<p class="m-0 text-sm text-text-muted">
						Notifications are per workspace site. Each workspace site has its own browser permission
						and subscription, so enable notifications separately on every workspace site where you
						want alerts.
					</p>
					{permissionDenied ? (
						<p class="m-0 text-sm text-text-muted">
							Notifications are blocked in your browser settings for this site. Allow them in your
							browser, then reload this page to enable notifications.
						</p>
					) : (
						<>
							<p class="m-0 text-sm text-text-base">
								{subscribed
									? deliveryPaused
										? "Notifications are paused on this device."
										: "Notifications are enabled on this device."
									: keyMismatch
										? "Notifications must be re-enabled on this device to use the server's current notification key."
										: "Notifications are off on this device."}
							</p>
							{subscribed && deliveryPaused && (
								<p class="m-0 text-sm text-text-muted">
									Recent notifications could not be delivered. Resume notifications to re-enable
									delivery on this device.
								</p>
							)}
							<p class="m-0 text-sm text-text-muted">
								Notifications show only a fixed category message ("You have a new assignment" or
								"You have a new reply"). No issue title, project name, comment or address is shown.
							</p>
							<div class="flex flex-wrap items-center gap-2">
								{subscribed && deliveryPaused && (
									<Button
										variant="primary"
										disabled={busy !== null}
										onClick={() => void handleEnable()}
									>
										{busy === "enable" ? "Resuming…" : "Resume notifications"}
									</Button>
								)}
								{subscribed ? (
									<Button
										variant="outline"
										disabled={busy !== null}
										onClick={() => void handleDisable()}
									>
										{busy === "disable" ? "Turning off…" : "Turn off notifications"}
									</Button>
								) : (
									<Button
										variant="primary"
										disabled={busy !== null}
										onClick={() => void handleEnable()}
									>
										{busy === "enable"
											? "Enabling…"
											: keyMismatch
												? "Re-enable notifications"
												: "Enable notifications"}
									</Button>
								)}
							</div>
						</>
					)}
				</Card>
			)}

			{error && <FormError>{error}</FormError>}
			{notice && (
				<p role="status" class="m-0 text-sm text-text-muted">
					{notice}
				</p>
			)}

			{supported && !featureUnavailable && !loadError && (
				<section aria-labelledby="notification-projects-heading">
					<h2 id="notification-projects-heading" class="section-title mt-0 mb-1">
						Projects
					</h2>
					<p class="m-0 mb-3 text-sm text-text-muted">
						Choose which projects in this workspace can send you notifications. These preferences
						are saved to your account and apply to every device where you enable notifications for
						this workspace.
					</p>
					{projects.length === 0 ? (
						<p class="m-0 text-sm text-text-muted">You do not have access to any projects yet.</p>
					) : (
						<ul class="m-0 list-none p-0">
							{projects.map((project) => (
								<li key={project.id} class="border-b border-border py-1.5 last:border-b-0">
									<Switch
										label={`${project.key} · ${project.name}`}
										checked={project.enabled}
										disabled={togglingProjectId === project.id}
										onChange={(next) => void handleToggleProject(project, next)}
									/>
								</li>
							))}
						</ul>
					)}
				</section>
			)}
		</div>
	);
}
