import { useEffect, useRef } from "preact/hooks";
import { PUSH_VIEWING_ISSUE_MESSAGE_TYPE, type PushViewingIssueMessage } from "../utils/push";

// Page side of the service worker's focused-window check (RFC #613).
//
// A focused issue tab usually canonicalises to a pretty URL
// (/projects/<KEY>/issues/<N>/<slug>) that carries no issue UUID, so the worker cannot
// decide from the URL alone whether a notification is for the issue already on screen.
// The worker posts `{ type, issueId }` to focused visible clients with a transferred
// MessagePort; the page answers on that port whether it is currently showing that
// issue. This is a hint for push duplicate suppression only — never permission — and it
// works with or without the realtime hub.

// The message name is shared with the service-worker side (utils/push.ts), so the two
// halves of the protocol cannot drift apart.
export const ISSUE_VIEW_QUERY_TYPE = PUSH_VIEWING_ISSUE_MESSAGE_TYPE;

type ViewingIssueQuery = Pick<PushViewingIssueMessage, "type"> & { issueId?: unknown };

function isIssueViewQuery(data: unknown): data is ViewingIssueQuery {
	return (
		typeof data === "object" &&
		data !== null &&
		(data as { type?: unknown }).type === PUSH_VIEWING_ISSUE_MESSAGE_TYPE
	);
}

/**
 * Listen for the worker's viewing-issue query while the page is mounted. `getIssueId`
 * is evaluated when a query arrives, so the answer follows the currently loaded issue.
 * Returns the cleanup function that removes the listener on unmount.
 */
export function answerIssueViewQueries(getIssueId: () => string | null): () => void {
	if (typeof navigator === "undefined" || !navigator.serviceWorker) return () => {};
	const container = navigator.serviceWorker;
	if (typeof container.addEventListener !== "function") return () => {};

	const onMessage = (event: MessageEvent) => {
		if (!isIssueViewQuery(event.data)) return;
		const port = event.ports?.[0];
		if (!port) return;
		const requested = event.data.issueId;
		const current = getIssueId();
		const viewing = typeof requested === "string" && !!current && requested === current;
		try {
			port.postMessage(viewing);
		} catch {
			// The worker's timeout already gave up and closed its end.
		} finally {
			try {
				port.close();
			} catch {
				// Already closed with the port transfer.
			}
		}
	};

	container.addEventListener("message", onMessage);
	return () => container.removeEventListener("message", onMessage);
}

/** Mount the viewing-issue query for as long as this issue detail is on screen. */
export function useIssueViewQuery(issueId: string | null): void {
	const issueIdRef = useRef(issueId);
	issueIdRef.current = issueId;
	useEffect(() => answerIssueViewQueries(() => issueIdRef.current), []);
}
