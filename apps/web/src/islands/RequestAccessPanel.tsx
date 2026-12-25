import { useEffect, useState } from "preact/hooks";
import { messageRef, renderUiError, t, type UiError } from "../i18n";
import { formatDateTime } from "../lib/date";
import {
	describeRequesterError,
	isAlreadyPendingError,
	type RequestAccessResponse,
} from "../utils/access-requests";
import { apiFetch } from "../utils/api-client";
import { resolveWorkspaceSlug } from "../utils/workspace";
import { Button } from "./ui/Button";
import { Field } from "./ui/Field";
import { FormError } from "./ui/FormError";
import { Input, Textarea } from "./ui/Input";
import { CheckIcon } from "./ui/icons";

const CARD = "border border-border rounded-lg bg-surface p-4 max-w-2xl";
const SLUG_PATTERN = /^[a-z0-9-]{2,50}$/;
const EXAMPLE_WORKSPACE_SLUG = "projektor";

interface PendingRequest {
	workspaceSlug: string;
	message: string | null;
	createdAt?: number;
	alreadyPending: boolean;
}

function validateSlug(value: string): UiError | null {
	if (!value) return messageRef("common.workspaceSlugRequired");
	if (!SLUG_PATTERN.test(value)) {
		return messageRef("common.workspaceSlugInvalid");
	}
	return null;
}

export default function RequestAccessPanel({ workspaceSlug }: { workspaceSlug?: string }) {
	const [slug, setSlug] = useState(workspaceSlug ?? "");
	const [message, setMessage] = useState("");
	const [submitting, setSubmitting] = useState(false);
	const [error, setError] = useState<UiError | null>(null);
	const [pending, setPending] = useState<PendingRequest | null>(null);

	useEffect(() => {
		setSlug((prev) => (prev ? prev : resolveWorkspaceSlug(workspaceSlug)));
	}, [workspaceSlug]);

	async function submit(e: Event) {
		e.preventDefault();
		if (submitting) return;
		const workspace = slug.trim();
		const validation = validateSlug(workspace);
		if (validation) {
			setError(validation);
			return;
		}

		setSubmitting(true);
		setError(null);
		const note = message.trim();
		try {
			const created = await apiFetch<RequestAccessResponse>("/api/access-requests", {
				method: "POST",
				body: note ? { workspaceSlug: workspace, message: note } : { workspaceSlug: workspace },
			});
			setPending({
				workspaceSlug: created.workspaceSlug ?? workspace,
				message: created.message ?? (note || null),
				createdAt: created.createdAt,
				alreadyPending: false,
			});
		} catch (err) {
			if (isAlreadyPendingError(err)) {
				setPending({ workspaceSlug: workspace, message: null, alreadyPending: true });
			} else {
				setError(describeRequesterError(err, workspace));
			}
		} finally {
			setSubmitting(false);
		}
	}

	function startAnother() {
		setPending(null);
		setSlug("");
		setMessage("");
		setError(null);
	}

	if (pending) {
		return (
			<section class={CARD} aria-labelledby="access-request-pending-heading" aria-live="polite">
				<div role="status" class="flex flex-col gap-2">
					<div class="flex items-center gap-2">
						<CheckIcon className="h-5 w-5" aria-hidden="true" />
						<h2 id="access-request-pending-heading" class="section-title m-0">
							{pending.alreadyPending
								? t("common.accessRequestAlreadyPending")
								: t("common.accessRequestSent")}
						</h2>
					</div>
					<p class="m-0 text-sm text-text-base">
						{pending.alreadyPending ? (
							<>
								{t("common.alreadyAskedToJoin")} <strong>{pending.workspaceSlug}</strong>
								{t("common.alreadyAskedToJoinAfter")}
							</>
						) : (
							<>
								{t("common.requestToJoin")} <strong>{pending.workspaceSlug}</strong>
								{t("common.requestToJoinAfter")}
							</>
						)}
					</p>
					{pending.createdAt !== undefined && (
						<p class="m-0 text-xs text-text-muted">
							{t("common.sent")}{" "}
							<time dateTime={new Date(pending.createdAt * 1000).toISOString()}>
								{formatDateTime(pending.createdAt)}
							</time>
							.
						</p>
					)}
					{pending.message && (
						<p class="m-0 text-sm text-text-muted whitespace-pre-wrap break-words">
							{t("common.yourNote")} {pending.message}
						</p>
					)}
					<div class="mt-2">
						<Button variant="outline" onClick={startAnother}>
							{t("common.requestDifferentWorkspace")}
						</Button>
					</div>
				</div>
			</section>
		);
	}

	return (
		<section class={CARD} aria-labelledby="request-access-heading">
			<h2 id="request-access-heading" class="section-title m-0 mb-1">
				{t("common.askToJoinWorkspace")}
			</h2>
			<p class="m-0 mb-4 text-sm text-text-muted">{t("common.askToJoinWorkspaceDescription")}</p>
			<form onSubmit={submit} noValidate>
				<Field
					label={t("common.workspaceSlug")}
					htmlFor="access-request-workspace-slug"
					required
					help={t("common.workspaceSlugHelp", { example: EXAMPLE_WORKSPACE_SLUG })}
				>
					<Input
						id="access-request-workspace-slug"
						name="workspaceSlug"
						value={slug}
						maxLength={50}
						placeholder={EXAMPLE_WORKSPACE_SLUG}
						autoCapitalize="none"
						autoCorrect="off"
						spellcheck={false}
						required
						disabled={submitting}
						aria-invalid={error ? "true" : undefined}
						aria-describedby={error ? "access-request-error" : undefined}
						onInput={(e) => {
							setSlug((e.target as HTMLInputElement).value);
							if (error) setError(null);
						}}
					/>
				</Field>
				<Field
					label={t("common.noteForOwnerOptional")}
					htmlFor="access-request-message"
					help={t("common.noteForOwnerHelp")}
				>
					<Textarea
						id="access-request-message"
						name="message"
						value={message}
						rows={3}
						maxLength={500}
						placeholder={t("common.noteForOwnerPlaceholder")}
						disabled={submitting}
						onInput={(e) => setMessage((e.target as HTMLTextAreaElement).value)}
					/>
				</Field>
				{error && (
					<FormError id="access-request-error" class="mb-3">
						{renderUiError(error)}
					</FormError>
				)}
				<Button type="submit" variant="primary" disabled={submitting}>
					{submitting ? t("common.sendingRequest") : t("common.requestAccess")}
				</Button>
			</form>
		</section>
	);
}
