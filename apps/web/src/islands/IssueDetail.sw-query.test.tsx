import { act, cleanup, render, screen, waitFor } from "@testing-library/preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ISSUE_VIEW_QUERY_TYPE } from "../lib/issue-view-query";
import { __resetLiveForTests } from "../lib/live";
import { __resetProjectStoreForTests } from "../lib/project-context";
import { getFeatureConfig } from "../utils/brand";
import IssueDetail from "./IssueDetail";

vi.mock("../utils/brand", () => ({ getFeatureConfig: vi.fn() }));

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

class MockWebSocket {
	static instances: MockWebSocket[] = [];
	constructor() {
		MockWebSocket.instances.push(this);
	}
	send() {}
	close() {}
}

const ISSUE = {
	id: "issue-1",
	number: 7,
	title: "Plain Task",
	body: "Original description",
	priority: "medium",
	assignee_id: null,
	assignee_name: null,
	parent_id: null,
	project_id: "proj-1",
	project_key: "PROJ",
	project_name: "Project",
	type_key: null,
	type_name: null,
	status_id: "st-todo",
	status_key: "todo",
	status_name: "Todo",
	status_category: "todo",
	sprint_id: null,
	created_at: 1000,
	updated_at: 1000,
	customFields: [],
	labels: [],
	tags: [],
};

const originalServiceWorker = Object.getOwnPropertyDescriptor(navigator, "serviceWorker");
let container: FakeServiceWorkerContainer;

beforeEach(() => {
	__resetProjectStoreForTests();
	__resetLiveForTests();
	MockWebSocket.instances = [];
	container = new FakeServiceWorkerContainer();
	Object.defineProperty(navigator, "serviceWorker", {
		value: container,
		configurable: true,
	});
	vi.stubGlobal("WebSocket", MockWebSocket);
	// Realtime is off: the SW query must still work as its fallback counterpart.
	vi.mocked(getFeatureConfig).mockResolvedValue({
		realtime: { enabled: false },
		webPush: { enabled: false, publicKey: null },
	});
	vi.stubGlobal(
		"fetch",
		vi.fn().mockImplementation((url: string) => {
			const u = String(url);
			const ok = (body: unknown) =>
				Promise.resolve({ ok: true, status: 200, json: async () => body });
			if (u.includes("/comments") || u.includes("/links") || u.includes("/api/files")) {
				return ok([]);
			}
			if (u.includes("task-statuses") || u.includes("task-types")) return ok([]);
			if (u.includes("/auth/me")) {
				return ok({ user: { id: "u1", email: "me@example.com", name: "Me" } });
			}
			if (u.includes("/api/workspaces/")) return ok({ members: [] });
			if (u.includes("/api/sprints")) return ok({ items: [] });
			if (u.includes("?parentId=")) return ok({ items: [] });
			if (u.includes("/api/issues/")) return ok(ISSUE);
			return ok({});
		})
	);
});

afterEach(() => {
	cleanup();
	__resetLiveForTests();
	if (originalServiceWorker) {
		Object.defineProperty(navigator, "serviceWorker", originalServiceWorker);
	} else {
		delete (navigator as unknown as { serviceWorker?: unknown }).serviceWorker;
	}
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("IssueDetail — service-worker viewing-issue query", () => {
	it("replies for the loaded issue while realtime is off, and cleans up on unmount", async () => {
		history.replaceState(null, "", "/issues/view?id=issue-1");
		const { unmount } = render(<IssueDetail workspaceSlug="ws" />);
		await screen.findByText("Plain Task");
		expect(MockWebSocket.instances).toHaveLength(0);

		const matching = fakePort();
		act(() => {
			container.send({ type: ISSUE_VIEW_QUERY_TYPE, issueId: "issue-1" }, [matching]);
		});
		expect(matching.postMessage).toHaveBeenCalledWith(true);
		expect(matching.close).toHaveBeenCalledTimes(1);

		const mismatch = fakePort();
		act(() => {
			container.send({ type: ISSUE_VIEW_QUERY_TYPE, issueId: "issue-2" }, [mismatch]);
		});
		expect(mismatch.postMessage).toHaveBeenCalledWith(false);
		expect(mismatch.close).toHaveBeenCalledTimes(1);

		unmount();
		const afterUnmount = fakePort();
		container.send({ type: ISSUE_VIEW_QUERY_TYPE, issueId: "issue-1" }, [afterUnmount]);
		expect(afterUnmount.postMessage).not.toHaveBeenCalled();
		expect(afterUnmount.close).not.toHaveBeenCalled();
	});

	it("answers by UUID on a canonicalised pretty URL once the issue resolves", async () => {
		history.replaceState(null, "", "/projects/PROJ/issues/7/plain-task");
		render(<IssueDetail workspaceSlug="ws" />);

		// Before the ref resolves there is no loaded issue UUID to match.
		const early = fakePort();
		act(() => {
			container.send({ type: ISSUE_VIEW_QUERY_TYPE, issueId: "issue-1" }, [early]);
		});
		expect(early.postMessage).toHaveBeenCalledWith(false);

		await screen.findByText("Plain Task");
		await waitFor(() => {
			const port = fakePort();
			container.send({ type: ISSUE_VIEW_QUERY_TYPE, issueId: "issue-1" }, [port]);
			expect(port.postMessage).toHaveBeenCalledWith(true);
		});
	});
});
