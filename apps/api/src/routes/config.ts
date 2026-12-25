import type { Env, HonoEnv } from "@projektor/types";
import { Hono } from "hono";
import { resolveWebPushConfig, webPushEnvFrom } from "../lib/web-push";

const router = new Hono<HonoEnv>();

function firstChar(value: string): string {
	return [...value][0] ?? "";
}

export function deriveBrandMark(name: string): string {
	const trimmed = name.trim();
	return trimmed ? firstChar(trimmed).toUpperCase() : "P";
}

export async function featureConfig(
	env: Pick<
		Env,
		"WORKSPACE_HUB" | "WEB_PUSH_PUBLIC_KEY" | "WEB_PUSH_PRIVATE_KEY" | "WEB_PUSH_SUBJECT"
	>
): Promise<{
	realtime: { enabled: boolean };
	webPush: { enabled: boolean; publicKey: string | null };
}> {
	const webPush = await resolveWebPushConfig(webPushEnvFrom(env));
	return {
		realtime: { enabled: Boolean(env.WORKSPACE_HUB) },
		webPush: webPush
			? { enabled: true, publicKey: webPush.publicKey }
			: { enabled: false, publicKey: null },
	};
}

router.get("/brand", async (c) => {
	const name = c.env.BRAND_NAME?.trim() || "Projektor";
	const markOverride = c.env.BRAND_MARK?.trim();
	const features = await featureConfig(c.env);
	return c.json(
		{
			name,
			mark: markOverride ? firstChar(markOverride) : deriveBrandMark(name),
			accent: c.env.BRAND_ACCENT?.trim() || null,
			onAccent: c.env.BRAND_ON_ACCENT?.trim() || null,
			logoUrl: c.env.BRAND_LOGO_URL?.trim() || null,
			features,
		},
		200,
		{ "Cache-Control": "public, max-age=300" }
	);
});

export { router as configRouter };
