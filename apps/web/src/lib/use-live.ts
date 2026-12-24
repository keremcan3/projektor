import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { apiFetch } from "../utils/api-client";
import { PUBLIC_VIEWER_EMAIL } from "../utils/public-viewer";
import { resolveWorkspaceSlug } from "../utils/workspace";
import {
	type LiveEvent,
	type LiveFilter,
	renewLiveFocus,
	setLiveFocus,
	subscribeLive,
} from "./live";

// The hub trusts a focus report for 600s; renewing every 4 minutes keeps "reading this
// issue" true for a long focused session without becoming a heartbeat.
const FOCUS_RENEW_MS = 4 * 60 * 1000;

export interface UseLiveOptions extends LiveFilter {
	workspaceSlug?: string;
	/** Skip the subscription entirely until the view knows what it is looking at. */
	enabled?: boolean;
	onEvent: (event: LiveEvent) => void;
	/** Reread authoritative state after the hub acknowledges a subscribe/reconnect. */
	onResync?: () => void;
}

/**
 * Subscribe a view to the tab's shared live connection. Handlers are kept in refs so a
 * re-render never tears down the subscription; only the filter contents matter.
 */
export function useLive(options: UseLiveOptions): void {
	const { workspaceSlug, enabled = true } = options;
	const onEventRef = useRef(options.onEvent);
	onEventRef.current = options.onEvent;
	const onResyncRef = useRef(options.onResync);
	onResyncRef.current = options.onResync;

	const projectsKey = JSON.stringify(options.projects ?? null);
	const eventTypesKey = JSON.stringify(options.eventTypes ?? null);

	useEffect(() => {
		if (!enabled) return;
		const projects = projectsKey === "null" ? undefined : (JSON.parse(projectsKey) as string[]);
		const eventTypes =
			eventTypesKey === "null" ? undefined : (JSON.parse(eventTypesKey) as string[]);
		return subscribeLive(
			{
				projects,
				eventTypes,
				onEvent: (event) => onEventRef.current(event),
				onResync: () => onResyncRef.current?.(),
			},
			resolveWorkspaceSlug(workspaceSlug)
		);
	}, [enabled, workspaceSlug, projectsKey, eventTypesKey]);
}

/**
 * Coalesce a burst of hints into one callback. A burst of comments or a batch of
 * status changes should produce one authoritative reread, not one per event.
 */
export function useLiveBurst(callback: () => void, delayMs = 80): () => void {
	const callbackRef = useRef(callback);
	callbackRef.current = callback;
	const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

	useEffect(
		() => () => {
			if (timerRef.current !== null) {
				clearTimeout(timerRef.current);
				timerRef.current = null;
			}
		},
		[]
	);

	return useCallback(() => {
		if (timerRef.current !== null) clearTimeout(timerRef.current);
		timerRef.current = setTimeout(() => {
			timerRef.current = null;
			callbackRef.current();
		}, delayMs);
	}, [delayMs]);
}

/**
 * Presence: report the issue being read while its detail is visible and the window has
 * focus; clear on blur, a hidden tab, page navigation or unmount. The hub uses this only
 * to skip a push for the same person, never as permission, and it is event-driven — no
 * heartbeat.
 */
export function useLiveFocus(issueId: string | null): void {
	useEffect(() => {
		if (!issueId) {
			setLiveFocus(null);
			return;
		}
		let active = true;
		let renewTimer: ReturnType<typeof setInterval> | null = null;
		const clearRenew = () => {
			if (renewTimer !== null) {
				clearInterval(renewTimer);
				renewTimer = null;
			}
		};
		const sync = () => {
			if (!active) return;
			const visible = document.visibilityState !== "hidden";
			const focused = typeof document.hasFocus === "function" ? document.hasFocus() : true;
			setLiveFocus(visible && focused ? issueId : null);
			clearRenew();
			if (visible && focused) {
				renewTimer = setInterval(() => {
					if (!active) return;
					if (document.visibilityState === "hidden") return;
					if (typeof document.hasFocus === "function" && !document.hasFocus()) return;
					renewLiveFocus();
				}, FOCUS_RENEW_MS);
			}
		};
		const clear = () => {
			clearRenew();
			setLiveFocus(null);
		};
		sync();
		window.addEventListener("focus", sync);
		window.addEventListener("blur", sync);
		window.addEventListener("pagehide", clear);
		document.addEventListener("visibilitychange", sync);
		// ClientRouter swaps the page body in place; clear before the island unmounts.
		document.addEventListener("astro:before-swap", clear);
		return () => {
			active = false;
			window.removeEventListener("focus", sync);
			window.removeEventListener("blur", sync);
			window.removeEventListener("pagehide", clear);
			document.removeEventListener("visibilitychange", sync);
			document.removeEventListener("astro:before-swap", clear);
			clearRenew();
			setLiveFocus(null);
		};
	}, [issueId]);
}

export interface LiveViewerGate {
	/** Whether the identity check has answered; live sockets stay closed until then. */
	ready: boolean;
	isPublicViewer: boolean;
}

/**
 * Identify the shared public viewer before opening a live socket. The API refuses
 * realtime upgrades for that account, so subscribing before the `/auth/me` answer would
 * open a connection only to have it rejected. The read is deduped by apiFetch when
 * another island already asked for the same path.
 */
export function useViewerGate(workspaceSlug: string | undefined): LiveViewerGate {
	const [gate, setGate] = useState<LiveViewerGate>({ ready: false, isPublicViewer: false });

	useEffect(() => {
		let cancelled = false;
		setGate({ ready: false, isPublicViewer: false });
		apiFetch<{ user?: { email?: string } }>("/auth/me", { workspaceSlug, on401: "throw" })
			.then((data) => {
				if (cancelled) return;
				setGate({ ready: true, isPublicViewer: data?.user?.email === PUBLIC_VIEWER_EMAIL });
			})
			.catch(() => {
				if (!cancelled) setGate({ ready: true, isPublicViewer: false });
			});
		return () => {
			cancelled = true;
		};
	}, [workspaceSlug]);

	return gate;
}
