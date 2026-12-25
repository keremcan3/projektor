import { useEffect, useState } from "preact/hooks";
import { type MessageKey, t } from "../i18n";
import { apiFetch } from "../utils/api-client";
import { resolveWorkspaceSlug } from "../utils/workspace";
import { Badge } from "./ui/Badge";
import { Button } from "./ui/Button";
import { CopyButton } from "./ui/CopyButton";
import { FormError } from "./ui/FormError";

interface Props {
	workspaceSlug?: string;
}

interface McpInfo {
	mcpUrl: string;
}

type ClientId = "chatgpt" | "codex" | "claude-app" | "claude-code" | "antigravity" | "other";
type AuthMethod = "oauth" | "token";

interface ClientDefinition {
	name?: string;
	nameKey?: MessageKey;
	verified: boolean;
	authMethods: AuthMethod[];
	copyKind: "url" | "command";
}

const CLIENTS: Record<ClientId, ClientDefinition> = {
	chatgpt: { name: "ChatGPT", verified: true, authMethods: ["oauth"], copyKind: "url" },
	codex: {
		name: "Codex CLI",
		verified: false,
		authMethods: ["oauth", "token"],
		copyKind: "command",
	},
	"claude-app": { name: "Claude app", verified: true, authMethods: ["oauth"], copyKind: "url" },
	"claude-code": {
		name: "Claude Code",
		verified: true,
		authMethods: ["oauth", "token"],
		copyKind: "command",
	},
	antigravity: {
		name: "Antigravity CLI",
		verified: false,
		authMethods: ["oauth", "token"],
		copyKind: "command",
	},
	other: {
		nameKey: "settings.connect.picker.clientOther",
		verified: false,
		authMethods: ["oauth", "token"],
		copyKind: "url",
	},
};

function clientName(client: ClientId): string {
	const definition = CLIENTS[client];
	return definition.nameKey ? t(definition.nameKey) : (definition.name ?? client);
}

const CLIENT_GROUPS: { id: string; labelKey: MessageKey; clients: ClientId[] }[] = [
	{
		id: "chatgpt-codex",
		labelKey: "settings.connect.picker.group.chatgptCodex",
		clients: ["chatgpt", "codex"],
	},
	{
		id: "claude",
		labelKey: "settings.connect.picker.group.claude",
		clients: ["claude-app", "claude-code"],
	},
	{
		id: "antigravity",
		labelKey: "settings.connect.picker.group.antigravity",
		clients: ["antigravity"],
	},
	{ id: "others", labelKey: "settings.connect.picker.group.others", clients: ["other"] },
];

const COPY_TEXT_CLASS =
	"flex-1 min-w-0 font-mono text-ui px-2 py-[0.375rem] bg-bg border border-border rounded-sm text-text-base break-all whitespace-pre-wrap";
const STEP_LIST_CLASS = "m-0 mt-2 pl-5 list-decimal text-sm text-text-base [&>li]:mb-2";
const OPTIONAL_TEXT_CLASS = "m-0 mt-2 text-xs text-text-muted";
const OPTION_CARD_CLASS =
	"flex cursor-pointer items-center gap-2 rounded-md border px-3 py-2.5 text-sm text-text-base transition-colors";
const GROUP_LABEL_CLASS = "m-0 text-xs font-semibold uppercase tracking-wider text-text-muted";
const OPTION_SELECTED_CLASS = "border-accent bg-accent-soft";
const OPTION_IDLE_CLASS = "border-border bg-surface hover:border-accent";

function copyTextFor(client: ClientId, url: string, auth: AuthMethod): string {
	switch (client) {
		case "claude-code":
			return auth === "token"
				? `claude mcp add --transport http projektor "${url}" --header "Authorization: Bearer <token>"`
				: `claude mcp add --transport http projektor "${url}"`;
		case "codex":
			return auth === "token"
				? `codex mcp add projektor --url "${url}" --bearer-token-env-var PROJEKTOR_TOKEN`
				: `codex mcp add projektor --url "${url}"`;
		case "antigravity":
			return auth === "token"
				? `agy mcp add --type http -H "Authorization: Bearer <token>" projektor "${url}"`
				: `agy mcp add --type http projektor "${url}"`;
		default:
			return url;
	}
}

function ServerUrl({ failed, onRetry }: { failed: boolean; onRetry: () => void }) {
	if (failed) {
		return (
			<div class="flex flex-wrap items-center gap-2">
				<FormError class="m-0">{t("settings.connect.serverUrlFailed")}</FormError>
				<Button variant="outline" onClick={onRetry}>
					{t("common.retry")}
				</Button>
			</div>
		);
	}
	return <p class="m-0 text-sm text-text-muted">{t("settings.connect.serverUrlLoading")}</p>;
}

function ClientSteps({ client, auth }: { client: ClientId; auth: AuthMethod }) {
	switch (client) {
		case "chatgpt":
			return (
				<ol class={STEP_LIST_CLASS}>
					<li>
						{t("settings.connect.picker.chatgpt.step1Start")}{" "}
						<strong>{t("settings.connect.verified.chatgptPlugins")}</strong>{" "}
						{t("settings.connect.picker.chatgpt.step1Between")}{" "}
						<strong>{t("settings.connect.verified.chatgptAddServer")}</strong>
						{t("settings.connect.picker.chatgpt.step1End")}
					</li>
					<li>
						{t("settings.connect.picker.chatgpt.step2Start")}{" "}
						<strong>{t("settings.connect.verified.chatgptConnection")}</strong>
						{t("settings.connect.picker.chatgpt.step2Between")}{" "}
						<strong>{t("settings.connect.verified.chatgptCreatePlugin")}</strong>
						{t("settings.connect.picker.chatgpt.step2End")}
					</li>
					<li>
						{t("settings.connect.picker.chatgpt.step3Before")} <code>@</code>{" "}
						{t("settings.connect.picker.chatgpt.step3After")}
					</li>
					<li>
						{t("settings.connect.picker.chatgpt.step4Before")} <code>list_workspaces</code>{" "}
						{t("settings.connect.picker.chatgpt.step4After")}{" "}
						<strong>{t("settings.connect.verified.chatgptSettingsApps")}</strong>
						{t("settings.connect.picker.chatgpt.step4End")}
					</li>
				</ol>
			);
		case "claude-app":
			return (
				<ol class={STEP_LIST_CLASS}>
					<li>{t("settings.connect.picker.claudeApp.step1")}</li>
					<li>{t("settings.connect.picker.claudeApp.step2")}</li>
					<li>
						{t("settings.connect.picker.claudeApp.step3Before")} <code>list_workspaces</code>{" "}
						{t("settings.connect.picker.claudeApp.step3After")}
					</li>
				</ol>
			);
		case "claude-code":
			return (
				<ol class={STEP_LIST_CLASS}>
					<li>{t("settings.connect.picker.addServerCommand")}</li>
					{auth === "token" ? (
						<li>
							{t("settings.connect.picker.createTokenReplace")} <code>&lt;token&gt;</code>{" "}
							{t("settings.connect.picker.claudeCode.tokenAfter")}
						</li>
					) : (
						<li>
							{t("settings.connect.picker.run")} <code>/mcp</code>{" "}
							{t("settings.connect.picker.claudeCode.oauthAfter")}
						</li>
					)}
					<li>
						{t("settings.connect.picker.verifyWith")} <code>/mcp</code>{" "}
						{t("settings.connect.picker.claudeCode.verifyBetween")} <code>list_workspaces</code>{" "}
						{t("settings.connect.picker.callConfirmWorkspace")}
					</li>
				</ol>
			);
		case "codex":
			return (
				<ol class={STEP_LIST_CLASS}>
					<li>{t("settings.connect.picker.addServerCommand")}</li>
					{auth === "token" ? (
						<>
							<li>
								{t("settings.connect.picker.codex.tokenExportBefore")}{" "}
								<code>export PROJEKTOR_TOKEN="&lt;token&gt;"</code>
								{t("settings.connect.picker.codex.tokenExportEnd")}
							</li>
							<li>
								{t("settings.connect.picker.codex.tokenBefore")} <code>PROJEKTOR_TOKEN</code>{" "}
								{t("settings.connect.picker.codex.tokenAfter")}
							</li>
						</>
					) : (
						<li>
							{t("settings.connect.picker.run")} <code>codex mcp login projektor</code>{" "}
							{t("settings.connect.picker.codex.oauthAfter")}
						</li>
					)}
					<li>
						{t("settings.connect.picker.codex.verifyBefore")} <code>/mcp</code>{" "}
						{t("settings.connect.picker.codex.verifyBetween")} <code>list_workspaces</code>{" "}
						{t("settings.connect.picker.codex.verifyAfter")}
					</li>
				</ol>
			);
		case "antigravity":
			return (
				<ol class={STEP_LIST_CLASS}>
					<li>
						{t("settings.connect.picker.antigravity.step1Before")} <code>http(s)</code>
						{t("settings.connect.picker.antigravity.step1Between")} <code>--type http</code>{" "}
						{t("settings.connect.picker.antigravity.step1After")}
					</li>
					{auth === "token" ? (
						<li>
							{t("settings.connect.picker.createTokenReplace")} <code>&lt;token&gt;</code>{" "}
							{t("settings.connect.picker.antigravity.tokenAfterToken")} <code>serverUrl</code>{" "}
							{t("settings.connect.picker.antigravity.or")} <code>url</code>
							{t("settings.connect.picker.antigravity.afterUrl")} <code>headers</code>{" "}
							{t("settings.connect.picker.antigravity.under")} <code>mcpServers.&lt;name&gt;</code>{" "}
							{t("settings.connect.picker.antigravity.in")}{" "}
							<code>~/.gemini/config/mcp_config.json</code>
							{t("settings.connect.picker.antigravity.tokenEnd")}
						</li>
					) : (
						<li>
							{t("settings.connect.picker.antigravity.oauthBefore")} <code>/mcp</code>{" "}
							{t("settings.connect.picker.antigravity.oauthBetween")} <code>[Auth Needed]</code>
							{t("settings.connect.picker.antigravity.oauthAfter")}{" "}
							<strong>{t("settings.connect.picker.antigravity.authenticate")}</strong>
							{t("settings.connect.picker.antigravity.oauthEnd")}
						</li>
					)}
					<li>
						{t("settings.connect.picker.verifyWith")} <code>agy mcp list</code> {t("common.or")}{" "}
						<code>/mcp</code>
						{t("settings.connect.picker.antigravity.verifyAfter")} <code>list_workspaces</code>{" "}
						{t("settings.connect.picker.call")}
					</li>
				</ol>
			);
		case "other":
			return (
				<ol class={STEP_LIST_CLASS}>
					{auth === "token" ? (
						<>
							<li>{t("settings.connect.picker.other.createToken")}</li>
							<li>
								{t("settings.connect.picker.other.addServerBefore")}{" "}
								<strong>{t("settings.connect.picker.streamableHttp")}</strong>{" "}
								{t("settings.connect.picker.other.addServerAfter")}
							</li>
							<li>
								{t("settings.connect.picker.other.sendTokenBefore")}{" "}
								<code>Authorization: Bearer &lt;token&gt;</code>{" "}
								{t("settings.connect.picker.other.sendTokenAfter")}
							</li>
						</>
					) : (
						<>
							<li>
								{t("settings.connect.picker.other.addServerBefore")}{" "}
								<strong>{t("settings.connect.picker.streamableHttp")}</strong>{" "}
								{t("settings.connect.picker.other.addServerAfter")}
							</li>
							<li>{t("settings.connect.picker.other.oauthStep")}</li>
						</>
					)}
					<li>
						{t("settings.connect.picker.other.verifyBefore")} <code>list_workspaces</code>{" "}
						{t("settings.connect.picker.callConfirmWorkspace")}
					</li>
				</ol>
			);
		default:
			return null;
	}
}

function DcrNote() {
	return <p class={OPTIONAL_TEXT_CLASS}>{t("settings.connect.picker.dcrNote")}</p>;
}

function ClientPanel({
	client,
	auth,
	mcpUrl,
	failed,
	onAuthChange,
	onRetry,
}: {
	client: ClientId;
	auth: AuthMethod;
	mcpUrl: string | null;
	failed: boolean;
	onAuthChange: (auth: AuthMethod) => void;
	onRetry: () => void;
}) {
	const definition = CLIENTS[client];
	const supportsToken = definition.authMethods.includes("token");
	const effectiveAuth = supportsToken ? auth : "oauth";
	const copyText = mcpUrl ? copyTextFor(client, mcpUrl, effectiveAuth) : null;
	const isCommand = definition.copyKind === "command";

	return (
		<section
			class="mt-4 border-t border-border pt-4"
			aria-labelledby="connect-agent-selected-client"
		>
			<div class="flex flex-wrap items-center gap-2">
				<h3 id="connect-agent-selected-client" class="m-0 text-sm font-semibold text-text-base">
					{clientName(client)}
				</h3>
				<Badge
					class={
						definition.verified
							? "badge-pill bg-success-bg text-success-text border border-success-border"
							: "badge-pill bg-warning-bg text-text-base border border-warning-border"
					}
				>
					{definition.verified
						? t("settings.connect.picker.verified")
						: t("settings.connect.picker.notVerified")}
				</Badge>
			</div>
			<div class="mt-3">
				{supportsToken ? (
					<fieldset class="m-0 border-0 p-0">
						<legend class="p-0 text-xs font-semibold uppercase tracking-wider text-text-muted">
							{t("settings.connect.picker.signInMethod")}
						</legend>
						<div class="mt-1 flex flex-wrap gap-2">
							{(["oauth", "token"] as const).map((method) => {
								const selected = effectiveAuth === method;
								return (
									<label
										key={method}
										class={`${OPTION_CARD_CLASS} ${selected ? OPTION_SELECTED_CLASS : OPTION_IDLE_CLASS}`}
									>
										<input
											type="radio"
											name="connect-agent-auth"
											value={method}
											checked={selected}
											onChange={() => onAuthChange(method)}
										/>
										{method === "oauth"
											? t("settings.connect.picker.oauth")
											: t("settings.connect.picker.apiToken")}
									</label>
								);
							})}
						</div>
					</fieldset>
				) : (
					<p class="m-0 text-sm text-text-base">
						<span class="font-semibold">{t("settings.connect.picker.signInMethodLabel")}</span>{" "}
						{t("settings.connect.picker.oauth")}
					</p>
				)}
			</div>
			<div class="mt-3">
				{mcpUrl && copyText ? (
					<>
						<p class="m-0 mb-1 text-xs font-semibold uppercase tracking-wider text-text-muted">
							{isCommand
								? t("settings.connect.picker.command")
								: t("settings.connect.picker.serverUrl")}
						</p>
						<div class="flex flex-col gap-2 sm:flex-row sm:items-start">
							<code class={COPY_TEXT_CLASS}>{copyText}</code>
							<CopyButton
								key={`${client}-${effectiveAuth}-${mcpUrl}`}
								text={copyText}
								label={
									isCommand
										? t("settings.connect.picker.copyCommand")
										: t("settings.connect.picker.copyServerUrl")
								}
							/>
						</div>
					</>
				) : failed ? (
					<ServerUrl failed={failed} onRetry={onRetry} />
				) : (
					<p class="m-0 text-sm text-text-muted">{t("settings.connect.serverUrlLoading")}</p>
				)}
			</div>
			<ClientSteps client={client} auth={effectiveAuth} />
			{client === "other" && <DcrNote />}
			{!definition.verified && (
				<p class={OPTIONAL_TEXT_CLASS}>{t("settings.connect.picker.notChecked")}</p>
			)}
		</section>
	);
}

export default function ConnectAgentGuide({ workspaceSlug: propWorkspaceSlug }: Props) {
	const workspaceSlug = resolveWorkspaceSlug(propWorkspaceSlug);
	const [mcpUrl, setMcpUrl] = useState<string | null>(null);
	const [failed, setFailed] = useState(false);
	const [attempt, setAttempt] = useState(0);
	const [selectedClient, setSelectedClient] = useState<ClientId | null>(null);
	const [authMethod, setAuthMethod] = useState<AuthMethod>("oauth");

	useEffect(() => {
		if (!workspaceSlug) return;
		let cancelled = false;
		setMcpUrl(null);
		setFailed(false);
		apiFetch<McpInfo>(`/api/workspaces/${workspaceSlug}/mcp-info`, { workspaceSlug })
			.then((data) => {
				if (!cancelled) setMcpUrl(data.mcpUrl);
			})
			.catch(() => {
				if (!cancelled) setFailed(true);
			});
		return () => {
			cancelled = true;
		};
	}, [workspaceSlug, attempt]);

	if (!workspaceSlug) return null;

	function selectClient(client: ClientId) {
		setSelectedClient(client);
		setAuthMethod("oauth");
	}

	return (
		<div class="mb-6 px-5 py-4 bg-surface border border-border rounded-lg">
			<fieldset class="m-0 border-0 p-0">
				<legend class="m-0 text-base font-semibold text-text-base">
					{t("settings.connect.picker.heading")}
				</legend>
				<p class="m-0 mt-1 text-xs text-text-muted">{t("settings.connect.picker.intro")}</p>
				<div class="mt-4 flex flex-col gap-4">
					{CLIENT_GROUPS.map((group) => (
						<fieldset key={group.id} class="m-0 border-0 p-0">
							<legend id={`connect-agent-group-${group.id}`} class={`${GROUP_LABEL_CLASS} p-0`}>
								{t(group.labelKey)}
							</legend>
							<div class="mt-2 grid gap-2 sm:grid-cols-2">
								{group.clients.map((client) => {
									const selected = selectedClient === client;
									return (
										<label
											key={client}
											class={`${OPTION_CARD_CLASS} ${selected ? OPTION_SELECTED_CLASS : OPTION_IDLE_CLASS}`}
										>
											<input
												type="radio"
												name="connect-agent-client"
												value={client}
												checked={selected}
												onChange={() => selectClient(client)}
											/>
											<span class="font-medium">{clientName(client)}</span>
										</label>
									);
								})}
							</div>
						</fieldset>
					))}
				</div>
			</fieldset>
			{selectedClient ? (
				<ClientPanel
					key={selectedClient}
					client={selectedClient}
					auth={authMethod}
					mcpUrl={mcpUrl}
					failed={failed}
					onAuthChange={setAuthMethod}
					onRetry={() => setAttempt((n) => n + 1)}
				/>
			) : (
				<>
					<p class="m-0 mt-4 text-sm text-text-muted">{t("settings.connect.picker.prompt")}</p>
					{failed && (
						<div class="mt-3">
							<ServerUrl failed={failed} onRetry={() => setAttempt((n) => n + 1)} />
						</div>
					)}
				</>
			)}
		</div>
	);
}
