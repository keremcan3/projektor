import { env, SELF } from "cloudflare:test";
import type { PluginContext } from "@projektor/types";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pluginRegistry } from "../plugins/registry";
import { authHeaders, seedIssue, seedToken } from "./helpers";
import {
	decryptPushBody,
	seedPushFixture,
	seedPushSubscription,
	stubPushFetch,
	VAPID_PRIVATE,
	VAPID_PUBLIC,
	VAPID_SUBJECT,
} from "./push-helpers";
import { resetRateLimits } from "./rate-limit-reset";

const PROBE_ID = "push-context-probe";
let capturedCtx: PluginContext | undefined;

pluginRegistry.register({
	id: PROBE_ID,
	name: "push context probe",
	version: "0.0.0",
	mcpTools: [
		{
			name: "push_context_probe",
			description: "captures the service context passed to a plugin MCP tool handler",
			inputSchema: { type: "object", properties: {} },
			handler: async (_args, ctx) => {
				capturedCtx = ctx;
				return { captured: true };
			},
		},
	],
});

/** Sets the WEB_PUSH_* vars and returns a restore function. */
function installWebPushEnv(): () => void {
	const previous = {
		publicKey: env.WEB_PUSH_PUBLIC_KEY,
		privateKey: env.WEB_PUSH_PRIVATE_KEY,
		subject: env.WEB_PUSH_SUBJECT,
	};
	env.WEB_PUSH_PUBLIC_KEY = VAPID_PUBLIC;
	env.WEB_PUSH_PRIVATE_KEY = VAPID_PRIVATE;
	env.WEB_PUSH_SUBJECT = VAPID_SUBJECT;
	return () => {
		env.WEB_PUSH_PUBLIC_KEY = previous.publicKey;
		env.WEB_PUSH_PRIVATE_KEY = previous.privateKey;
		env.WEB_PUSH_SUBJECT = previous.subject;
	};
}

async function mcpCall(
	workspaceId: string,
	token: string,
	name: string,
	args: unknown
): Promise<Response> {
	await resetRateLimits();
	return SELF.fetch(`http://localhost/mcp/${workspaceId}`, {
		method: "POST",
		headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name, arguments: args },
		}),
	});
}

async function waitForFetch(
	fetchMock: ReturnType<typeof vi.fn>,
	count = 1,
	timeoutMs = 4000
): Promise<void> {
	const start = Date.now();
	while (fetchMock.mock.calls.length < count && Date.now() - start < timeoutMs) {
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(count);
}

function payloadOf(fetchMock: ReturnType<typeof vi.fn>, index: number) {
	const call = fetchMock.mock.calls[index] as unknown as [string, RequestInit];
	return decryptPushBody(call[1].body as Uint8Array);
}

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	capturedCtx = undefined;
});

describe("VAPID settings stay off ServiceCtx (PROJ-928)", () => {
	it("plugin MCP tool handlers receive a ctx with no Web Push secret fields", async () => {
		const restoreEnv = installWebPushEnv();
		try {
			const f = await seedPushFixture();
			const token = await seedToken(f.workspace.id, f.owner.id);
			pluginRegistry.enableForWorkspace(f.workspace.id, PROBE_ID);

			const res = await mcpCall(f.workspace.id, token, "push_context_probe", {});
			expect(res.status).toBe(200);
			expect(capturedCtx).toBeDefined();

			const ctx = capturedCtx as unknown as Record<string, unknown>;
			expect("webPush" in ctx).toBe(false);
			expect(Object.keys(ctx)).not.toContain("webPush");
			expect(Object.keys(ctx)).not.toContain("WEB_PUSH_PRIVATE_KEY");
			expect(Object.values(ctx).includes(VAPID_PRIVATE)).toBe(false);
			expect(JSON.stringify(ctx.config)).not.toContain(VAPID_PRIVATE);
			expect(JSON.stringify(ctx.auth)).not.toContain(VAPID_PRIVATE);
			// The raw settings are still registered out-of-band for the push triggers.
			expect(JSON.stringify(ctx)).not.toContain(VAPID_PRIVATE);
		} finally {
			restoreEnv();
		}
	});

	it("MCP writes still trigger assignment push through the out-of-band settings", async () => {
		const restoreEnv = installWebPushEnv();
		try {
			const f = await seedPushFixture();
			const device = await seedPushSubscription(f.workspace.id, f.member.id);
			const token = await seedToken(f.workspace.id, f.owner.id);
			const fetchMock = stubPushFetch(201);

			const res = await mcpCall(f.workspace.id, token, "create_issue", {
				projectId: f.project.id,
				title: "MCP assigned issue",
				assigneeIds: [f.member.id],
			});
			expect(res.status).toBe(200);
			const body = (await res.json()) as {
				result: { content: Array<{ text: string }> };
			};
			const created = JSON.parse(body.result.content[0].text) as { id: string };
			expect(created.id).toBeTruthy();

			await waitForFetch(fetchMock);
			expect(fetchMock.mock.calls[0]![0]).toBe(device.endpoint);
			expect(await payloadOf(fetchMock, 0)).toEqual({
				kind: "assignment",
				path: `/issues/view?id=${created.id}`,
			});
		} finally {
			restoreEnv();
		}
	});

	it("REST writes still trigger assignment push through the out-of-band settings", async () => {
		const restoreEnv = installWebPushEnv();
		try {
			const f = await seedPushFixture();
			const issue = await seedIssue(f.workspace.id, f.project.id, f.owner.id, {
				title: "REST assigned issue",
			});
			const device = await seedPushSubscription(f.workspace.id, f.member.id);
			const token = await seedToken(f.workspace.id, f.owner.id);
			const fetchMock = stubPushFetch(201);

			await resetRateLimits();
			const res = await SELF.fetch(`http://localhost/api/issues/${issue.id}`, {
				method: "PATCH",
				headers: authHeaders(token, f.slug),
				body: JSON.stringify({ assigneeIds: [f.member.id] }),
			});
			expect(res.status).toBe(200);

			await waitForFetch(fetchMock);
			expect(fetchMock.mock.calls[0]![0]).toBe(device.endpoint);
			expect(await payloadOf(fetchMock, 0)).toEqual({
				kind: "assignment",
				path: `/issues/view?id=${issue.id}`,
			});
		} finally {
			restoreEnv();
		}
	});
});
