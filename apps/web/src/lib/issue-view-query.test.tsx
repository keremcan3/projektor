import { renderHook } from "@testing-library/preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PUSH_VIEWING_ISSUE_MESSAGE_TYPE } from "../utils/push";
import {
	answerIssueViewQueries,
	ISSUE_VIEW_QUERY_TYPE,
	useIssueViewQuery,
} from "./issue-view-query";

class FakeServiceWorkerContainer extends EventTarget {
	send(data: unknown, ports: MessagePort[] = []) {
		const event = new Event("message") as MessageEvent;
		Object.defineProperty(event, "data", { value: data });
		Object.defineProperty(event, "ports", { value: ports });
		this.dispatchEvent(event);
	}
}

function fakePort() {
	return {
		postMessage: vi.fn(),
		close: vi.fn(),
	} as unknown as MessagePort & {
		postMessage: ReturnType<typeof vi.fn>;
		close: ReturnType<typeof vi.fn>;
	};
}

const originalServiceWorker = Object.getOwnPropertyDescriptor(navigator, "serviceWorker");

let container: FakeServiceWorkerContainer;

beforeEach(() => {
	container = new FakeServiceWorkerContainer();
	Object.defineProperty(navigator, "serviceWorker", {
		value: container,
		configurable: true,
	});
});

afterEach(() => {
	if (originalServiceWorker) {
		Object.defineProperty(navigator, "serviceWorker", originalServiceWorker);
	} else {
		delete (navigator as unknown as { serviceWorker?: unknown }).serviceWorker;
	}
	vi.restoreAllMocks();
});

describe("answerIssueViewQueries", () => {
	it("uses the shared service-worker message type", () => {
		expect(ISSUE_VIEW_QUERY_TYPE).toBe(PUSH_VIEWING_ISSUE_MESSAGE_TYPE);
	});

	it("replies true on the transferred port when it is showing the requested issue", () => {
		const cleanup = answerIssueViewQueries(() => "issue-1");
		const port = fakePort();
		container.send({ type: ISSUE_VIEW_QUERY_TYPE, issueId: "issue-1" }, [port]);

		expect(port.postMessage).toHaveBeenCalledWith(true);
		expect(port.close).toHaveBeenCalledTimes(1);
		cleanup();
	});

	it("replies false for another issue or when no issue is loaded", () => {
		let current: string | null = "issue-1";
		const cleanup = answerIssueViewQueries(() => current);
		const mismatch = fakePort();
		container.send({ type: ISSUE_VIEW_QUERY_TYPE, issueId: "issue-2" }, [mismatch]);
		expect(mismatch.postMessage).toHaveBeenCalledWith(false);
		expect(mismatch.close).toHaveBeenCalledTimes(1);

		current = null;
		const unloaded = fakePort();
		container.send({ type: ISSUE_VIEW_QUERY_TYPE, issueId: "issue-1" }, [unloaded]);
		expect(unloaded.postMessage).toHaveBeenCalledWith(false);
		expect(unloaded.close).toHaveBeenCalledTimes(1);
		cleanup();
	});

	it("answers false for a non-string issue id", () => {
		const cleanup = answerIssueViewQueries(() => "issue-1");
		const port = fakePort();
		container.send({ type: ISSUE_VIEW_QUERY_TYPE, issueId: 42 }, [port]);
		expect(port.postMessage).toHaveBeenCalledWith(false);
		expect(port.close).toHaveBeenCalledTimes(1);
		cleanup();
	});

	it("ignores other messages and queries without a transferred port", () => {
		const cleanup = answerIssueViewQueries(() => "issue-1");
		const otherPort = fakePort();
		container.send({ type: "something-else", issueId: "issue-1" }, [otherPort]);
		container.send("projektor:is-viewing-issue", [fakePort()]);
		container.send({ type: ISSUE_VIEW_QUERY_TYPE, issueId: "issue-1" });
		expect(otherPort.postMessage).not.toHaveBeenCalled();
		expect(otherPort.close).not.toHaveBeenCalled();
		cleanup();
	});

	it("stops answering after cleanup", () => {
		const cleanup = answerIssueViewQueries(() => "issue-1");
		cleanup();
		const port = fakePort();
		container.send({ type: ISSUE_VIEW_QUERY_TYPE, issueId: "issue-1" }, [port]);
		expect(port.postMessage).not.toHaveBeenCalled();
		expect(port.close).not.toHaveBeenCalled();
	});

	it("evaluates the current issue id at query time", () => {
		let current = "issue-1";
		const cleanup = answerIssueViewQueries(() => current);
		const first = fakePort();
		container.send({ type: ISSUE_VIEW_QUERY_TYPE, issueId: "issue-1" }, [first]);
		expect(first.postMessage).toHaveBeenCalledWith(true);

		current = "issue-2";
		const second = fakePort();
		container.send({ type: ISSUE_VIEW_QUERY_TYPE, issueId: "issue-1" }, [second]);
		expect(second.postMessage).toHaveBeenCalledWith(false);
		const third = fakePort();
		container.send({ type: ISSUE_VIEW_QUERY_TYPE, issueId: "issue-2" }, [third]);
		expect(third.postMessage).toHaveBeenCalledWith(true);
		cleanup();
	});

	it("does nothing when the page has no service worker container", () => {
		Object.defineProperty(navigator, "serviceWorker", {
			value: undefined,
			configurable: true,
		});
		const cleanup = answerIssueViewQueries(() => "issue-1");
		expect(() => cleanup()).not.toThrow();
	});
});

describe("useIssueViewQuery", () => {
	it("follows issue changes and cleans up on unmount", () => {
		const { rerender, unmount } = renderHook(
			(props: { issueId: string | null }) => useIssueViewQuery(props.issueId),
			{ initialProps: { issueId: "issue-1" as string | null } }
		);

		const first = fakePort();
		container.send({ type: ISSUE_VIEW_QUERY_TYPE, issueId: "issue-1" }, [first]);
		expect(first.postMessage).toHaveBeenCalledWith(true);

		rerender({ issueId: "issue-2" });
		const second = fakePort();
		container.send({ type: ISSUE_VIEW_QUERY_TYPE, issueId: "issue-1" }, [second]);
		expect(second.postMessage).toHaveBeenCalledWith(false);
		const third = fakePort();
		container.send({ type: ISSUE_VIEW_QUERY_TYPE, issueId: "issue-2" }, [third]);
		expect(third.postMessage).toHaveBeenCalledWith(true);

		unmount();
		const afterUnmount = fakePort();
		container.send({ type: ISSUE_VIEW_QUERY_TYPE, issueId: "issue-2" }, [afterUnmount]);
		expect(afterUnmount.postMessage).not.toHaveBeenCalled();
	});
});
