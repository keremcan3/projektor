import { useEffect, useState } from "preact/hooks";
import { t } from "../i18n";
import { apiFetch } from "../utils/api-client";
import { resolveWorkspaceSlug } from "../utils/workspace";
import ProjectList from "./ProjectList";
import RequestAccessPanel from "./RequestAccessPanel";
import { Button } from "./ui/Button";
import { FormError } from "./ui/FormError";
import { Loading } from "./ui/Loading";
import { PageHeader } from "./ui/PageHeader";

interface MeResponse {
	user: { id: string; email: string; name: string };
	workspaces: Array<{ id: string; name: string; slug: string; role: string }>;
}

export default function WorkspaceHome({ workspaceSlug }: { workspaceSlug?: string }) {
	const [workspaces, setWorkspaces] = useState<MeResponse["workspaces"] | null>(null);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);
	const [attempt, setAttempt] = useState(0);

	useEffect(() => {
		let cancelled = false;
		setLoading(true);
		setError(null);
		apiFetch<MeResponse>("/auth/me", {
			workspaceSlug: resolveWorkspaceSlug(workspaceSlug),
			on401: "throw",
		})
			.then((data) => {
				if (cancelled) return;
				setWorkspaces(data.workspaces ?? []);
			})
			.catch((e) => {
				if (!cancelled) setError(String(e));
			})
			.finally(() => {
				if (!cancelled) setLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, [workspaceSlug, attempt]);

	if (loading && workspaces === null) {
		return (
			<>
				<PageHeader title={t("pages.home.heading")} />
				<Loading text={t("common.loadingWorkspaces")} />
			</>
		);
	}

	if (error) {
		return (
			<>
				<PageHeader title={t("pages.home.heading")} />
				<FormError class="mb-3">{t("common.loadWorkspacesFailed", { error })}</FormError>
				<Button variant="outline" onClick={() => setAttempt((n) => n + 1)}>
					{t("common.tryAgain")}
				</Button>
			</>
		);
	}

	if (workspaces !== null && workspaces.length === 0) {
		return (
			<>
				<PageHeader
					title={t("common.requestWorkspaceAccess")}
					description={t("common.requestWorkspaceAccessDescription")}
				/>
				<RequestAccessPanel workspaceSlug={workspaceSlug} />
			</>
		);
	}

	return (
		<>
			<PageHeader title={t("pages.home.heading")} />
			<ProjectList workspaceSlug={workspaceSlug} />
		</>
	);
}
