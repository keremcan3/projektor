// ResourceLimits island — mock-fetch tests.
//
// The island fetches GET /api/admin/resource-limits once and renders each
// resource with its measured usage next to its Free-plan limits. Usage the
// Worker cannot measure is shown as the API's usageNote, never guessed.
import { fireEvent, render, screen, waitFor, within } from "@testing-library/preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import ResourceLimits from "./ResourceLimits";

const PAYLOAD = {
	generatedAt: 1764720000,
	limitsAsOf: "2026-12-02",
	limitsSources: {
		workers: "https://developers.cloudflare.com/workers/platform/pricing/",
		d1: "https://developers.cloudflare.com/d1/platform/pricing/",
		kv: "https://developers.cloudflare.com/kv/platform/pricing/",
		r2: "https://developers.cloudflare.com/r2/pricing/",
	},
	resources: [
		{
			id: "workers",
			name: "Workers — projektor",
			binding: null,
			usage: null,
			usageNote:
				"Request and CPU usage are not visible from inside the Worker — Cloudflare reports them in the dashboard, not to the Worker.",
			limits: [{ label: "Requests", value: "100,000 / day" }],
		},
		{
			id: "d1",
			name: "D1 — projektor",
			binding: "DB",
			usage: {
				tables: [
					{ name: "issues", rows: 7 },
					{ name: "projects", rows: 8 },
				],
				totalRows: 15,
				sizeBytes: 40960,
			},
			usageNote: null,
			limits: [{ label: "Rows read", value: "5,000,000 / day" }],
		},
		{
			id: "kv",
			name: "Workers KV — projektor",
			binding: "KV",
			usage: { keys: 3, truncated: false },
			usageNote: null,
			limits: [{ label: "Keys read", value: "100,000 / day" }],
		},
		{
			id: "r2",
			name: "R2 — projektor-files",
			binding: "R2",
			usage: { objects: 2, totalBytes: 2048, truncated: false },
			usageNote: null,
			limits: [{ label: "Storage", value: "10 GB-month / month" }],
		},
	],
};

function mockFetch(body: unknown, ok = true, status = 200) {
	const fetchMock = vi.fn().mockResolvedValue({ ok, status, json: () => Promise.resolve(body) });
	vi.stubGlobal("fetch", fetchMock);
	return fetchMock;
}

interface AdminCall {
	url: string;
	method: string;
	body: unknown;
	headers: Record<string, string>;
}

function mockAdminFetch(options: { revoke?: () => { status: number; body: unknown } } = {}) {
	const calls: AdminCall[] = [];
	const fetchMock = vi.fn().mockImplementation((url: unknown, init?: RequestInit) => {
		const target = String(url);
		const method = init?.method ?? "GET";
		const headers = (init?.headers ?? {}) as Record<string, string>;
		const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
		calls.push({ url: target, method, body, headers });
		if (target === "/api/admin/resource-limits") {
			return Promise.resolve({
				ok: true,
				status: 200,
				json: () => Promise.resolve(PAYLOAD),
			});
		}
		if (target === "/api/admin/push/revoke" && method === "POST") {
			const result = options.revoke?.() ?? {
				status: 200,
				body: { ok: true, revokedDevices: 2 },
			};
			return Promise.resolve({
				ok: result.status < 400,
				status: result.status,
				headers: { get: () => null },
				json: () => Promise.resolve(result.body),
			});
		}
		return Promise.reject(new Error(`unexpected fetch: ${method} ${target}`));
	});
	vi.stubGlobal("fetch", fetchMock);
	return { fetchMock, calls };
}

async function openRevokeConfirmation(email: string) {
	const input = (await screen.findByLabelText(/Account email/i)) as HTMLInputElement;
	fireEvent.input(input, { target: { value: email } });
	fireEvent.click(screen.getByRole("button", { name: "Revoke push notifications" }));
	const dialog = await screen.findByRole("dialog", { name: "Revoke push notifications" });
	return { input, dialog };
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("ResourceLimits", () => {
	it("renders measured usage next to the Free-plan limits for D1, KV and R2", async () => {
		mockFetch(PAYLOAD);
		render(<ResourceLimits workspaceSlug="projektor" />);

		const d1 = await screen.findByTestId("resource-d1");
		expect(within(d1).getByText("15")).toBeTruthy();
		expect(within(d1).getByText("40.0 KiB")).toBeTruthy();
		expect(within(d1).getByText("issues")).toBeTruthy();
		expect(within(d1).getByText("7")).toBeTruthy();
		expect(within(d1).getByText(/5,000,000 \/ day/)).toBeTruthy();

		const kv = screen.getByTestId("resource-kv");
		expect(within(kv).getByText("3")).toBeTruthy();
		expect(within(kv).getByText(/100,000 \/ day/)).toBeTruthy();

		const r2 = screen.getByTestId("resource-r2");
		expect(within(r2).getByText("2")).toBeTruthy();
		expect(within(r2).getByText("2.0 KiB")).toBeTruthy();
		expect(within(r2).getByText(/10 GB-month \/ month/)).toBeTruthy();
	});

	it("shows the honest size note on the D1 card when D1 exposes no size", async () => {
		const payload = {
			...PAYLOAD,
			resources: PAYLOAD.resources.map((r) =>
				r.id === "d1"
					? {
							...r,
							usage: { ...(r.usage as object), sizeBytes: null },
							usageNote:
								"Database size is not visible from inside the Worker — D1 only exposes schema PRAGMAs, not storage size. The row counts above are measured.",
						}
					: r
			),
		};
		mockFetch(payload);
		render(<ResourceLimits workspaceSlug="projektor" />);

		const d1 = await screen.findByTestId("resource-d1");
		expect(within(d1).getByText("15")).toBeTruthy();
		expect(within(d1).queryByText(/KiB|MiB|GiB/)).toBeNull();
		expect(
			within(d1).getByText(/Database size is not visible from inside the Worker/)
		).toBeTruthy();
	});

	it("shows the API's usage note where usage is not visible from inside the app", async () => {
		mockFetch(PAYLOAD);
		render(<ResourceLimits workspaceSlug="projektor" />);

		const workers = await screen.findByTestId("resource-workers");
		expect(within(workers).getByText(/not visible from inside the Worker/)).toBeTruthy();
		expect(within(workers).getByText(/100,000 \/ day/)).toBeTruthy();
	});

	it("labels the limits as Free-plan limits as of the reported date", async () => {
		mockFetch(PAYLOAD);
		render(<ResourceLimits workspaceSlug="projektor" />);

		expect(await screen.findByText(/Free-plan limits as of 2026-12-02/)).toBeTruthy();
	});

	it("shows an error when the endpoint fails", async () => {
		mockFetch({ error: { message: "Internal error" } }, false, 500);
		render(<ResourceLimits workspaceSlug="projektor" />);

		expect(await screen.findByRole("alert")).toBeTruthy();
		expect(screen.getByRole("alert").textContent).toMatch(/Failed to load resource limits/);
		expect(screen.queryByTestId("revoke-push-notifications")).toBeNull();
	});

	it("explains who can see usage instead of an error when the caller is not a deployment admin", async () => {
		mockFetch({ error: { message: "Forbidden" } }, false, 403);
		render(<ResourceLimits workspaceSlug="projektor" />);

		expect(await screen.findByText(/only its admins/)).toBeTruthy();
		expect(screen.queryByRole("alert")).toBeNull();
		expect(screen.queryByTestId("revoke-push-notifications")).toBeNull();
	});
});

describe("ResourceLimits — revoke push notifications (deployment admin)", () => {
	it("renders the admin card with its scope explanation for deployment admins", async () => {
		mockAdminFetch();
		render(<ResourceLimits workspaceSlug="projektor" />);

		const card = await screen.findByTestId("revoke-push-notifications");
		expect(within(card).getByRole("heading", { name: "Revoke push notifications" })).toBeTruthy();
		expect(card.textContent).toMatch(/Deletes every browser push subscription for one email/i);
		expect(card.textContent).toMatch(/across all workspaces in this deployment/i);
		expect(card.textContent).toMatch(
			/does not remove workspace memberships, API tokens or OAuth grants/i
		);
	});

	it("requires confirmation before calling the endpoint and cancels safely", async () => {
		const { calls } = mockAdminFetch();
		render(<ResourceLimits workspaceSlug="projektor" />);

		const { input, dialog } = await openRevokeConfirmation("jane@example.com");
		expect(dialog.textContent).toMatch(/deletes every browser push subscription/i);
		expect(dialog.textContent).toContain("jane@example.com");
		expect(dialog.textContent).toMatch(
			/Workspace memberships, API tokens and OAuth grants are not changed/i
		);
		expect(calls.some((call) => call.url === "/api/admin/push/revoke")).toBe(false);

		fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

		expect(calls.some((call) => call.url === "/api/admin/push/revoke")).toBe(false);
		expect(input.value).toBe("jane@example.com");
	});

	it("posts the trimmed email after confirmation, shows the count, resets and allows another revocation", async () => {
		const counts = [2, 1];
		const { calls } = mockAdminFetch({
			revoke: () => ({
				status: 200,
				body: { ok: true, revokedDevices: counts.shift() ?? 0 },
			}),
		});
		render(<ResourceLimits workspaceSlug="projektor" />);

		const { input, dialog } = await openRevokeConfirmation("  jane@example.com  ");
		fireEvent.click(within(dialog).getByRole("button", { name: "Revoke" }));

		expect(
			await screen.findByText(/Revoked 2 push notification devices for jane@example\.com\./)
		).toBeTruthy();
		const first = calls.filter((call) => call.url === "/api/admin/push/revoke");
		expect(first).toHaveLength(1);
		expect(first[0]?.method).toBe("POST");
		expect(first[0]?.body).toEqual({ email: "jane@example.com" });
		expect(first[0]?.headers["X-Workspace-Slug"]).toBe("projektor");
		expect(input.value).toBe("");

		fireEvent.input(input, { target: { value: "bob@example.com" } });
		fireEvent.click(screen.getByRole("button", { name: "Revoke push notifications" }));
		const secondDialog = await screen.findByRole("dialog", {
			name: "Revoke push notifications",
		});
		fireEvent.click(within(secondDialog).getByRole("button", { name: "Revoke" }));

		expect(
			await screen.findByText(/Revoked 1 push notification device for bob@example\.com\./)
		).toBeTruthy();
		const revokes = calls.filter((call) => call.url === "/api/admin/push/revoke");
		expect(revokes).toHaveLength(2);
		expect(revokes[1]?.body).toEqual({ email: "bob@example.com" });
	});

	it("reports a zero-device result as no devices registered", async () => {
		mockAdminFetch({
			revoke: () => ({ status: 200, body: { ok: true, revokedDevices: 0 } }),
		});
		render(<ResourceLimits workspaceSlug="projektor" />);

		const { dialog } = await openRevokeConfirmation("nobody@example.com");
		fireEvent.click(within(dialog).getByRole("button", { name: "Revoke" }));

		expect(
			await screen.findByText(
				/Revoked 0 push notification devices for nobody@example\.com: no devices were registered for that account\./
			)
		).toBeTruthy();
	});

	it("validates and trims the email without opening confirmation for invalid input", async () => {
		const { calls } = mockAdminFetch();
		render(<ResourceLimits workspaceSlug="projektor" />);

		const input = (await screen.findByLabelText(/Account email/i)) as HTMLInputElement;
		fireEvent.click(screen.getByRole("button", { name: "Revoke push notifications" }));
		expect(await screen.findByRole("alert")).toBeTruthy();
		expect(screen.getByRole("alert").textContent).toMatch(/Enter the email address/i);
		expect(screen.queryByRole("dialog")).toBeNull();

		fireEvent.input(input, { target: { value: "not-an-email" } });
		fireEvent.click(screen.getByRole("button", { name: "Revoke push notifications" }));
		expect(await screen.findByRole("alert")).toBeTruthy();
		expect(screen.getByRole("alert").textContent).toMatch(/Enter a valid email address/i);
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(calls.some((call) => call.url === "/api/admin/push/revoke")).toBe(false);
	});

	it("shows a 403 from the revoke endpoint clearly", async () => {
		const { calls } = mockAdminFetch({
			revoke: () => ({ status: 403, body: { error: "Forbidden" } }),
		});
		render(<ResourceLimits workspaceSlug="projektor" />);

		const { input, dialog } = await openRevokeConfirmation("jane@example.com");
		fireEvent.click(within(dialog).getByRole("button", { name: "Revoke" }));

		expect(await screen.findByRole("alert")).toBeTruthy();
		expect(screen.getByRole("alert").textContent).toMatch(
			/Only deployment admins can revoke push notifications/
		);
		expect(input.value).toBe("jane@example.com");
		expect(calls.filter((call) => call.url === "/api/admin/push/revoke")).toHaveLength(1);
	});

	it("shows a generic API error from the revoke endpoint", async () => {
		mockAdminFetch({
			revoke: () => ({ status: 500, body: { error: "Push store unavailable" } }),
		});
		render(<ResourceLimits workspaceSlug="projektor" />);

		const { dialog } = await openRevokeConfirmation("jane@example.com");
		fireEvent.click(within(dialog).getByRole("button", { name: "Revoke" }));

		expect(await screen.findByRole("alert")).toBeTruthy();
		expect(screen.getByRole("alert").textContent).toContain("Push store unavailable");
	});

	it("shows a clear session message for an anonymous 401", async () => {
		mockAdminFetch({
			revoke: () => ({ status: 401, body: { error: "Unauthorized" } }),
		});
		render(<ResourceLimits workspaceSlug="projektor" />);

		const { dialog } = await openRevokeConfirmation("jane@example.com");
		fireEvent.click(within(dialog).getByRole("button", { name: "Revoke" }));

		expect(await screen.findByRole("alert")).toBeTruthy();
		expect(screen.getByRole("alert").textContent).toMatch(/session has expired/i);
	});
});
