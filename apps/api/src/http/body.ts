import type { HonoEnv } from "@projektor/types";
import type { Context } from "hono";
import { PayloadTooLargeError, ValidationError } from "../services/errors";

/**
 * PROJ-877: the one way routes read a JSON body. `c.req.json()` throws a SyntaxError
 * on malformed input, which used to surface as a 500; this turns it into the standard
 * 400 validation shape (via serviceErrToResponse, or app.onError for calls outside a
 * route's try).
 */
// Same `any` as c.req.json() so call sites that spread the body keep compiling; every
// consumer validates it with the service's Zod schema.
// biome-ignore lint/suspicious/noExplicitAny: mirrors c.req.json(); validated downstream
type JsonBody = any;

export async function jsonBody(
	c: Context<HonoEnv>,
	opts?: Readonly<{ maxBytes?: number }>
): Promise<JsonBody> {
	try {
		// Callers that accept small JSON payloads (browser Web Push registration) can cap
		// the raw body before parsing instead of buffering/parsing an arbitrarily large one.
		if (opts?.maxBytes !== undefined) {
			const declared = Number(c.req.header("content-length") ?? "");
			if (Number.isFinite(declared) && declared > opts.maxBytes) {
				throw new PayloadTooLargeError("Request body too large");
			}
			const text = await c.req.text();
			if (new TextEncoder().encode(text).byteLength > opts.maxBytes) {
				throw new PayloadTooLargeError("Request body too large");
			}
			return text.trim() === "" ? {} : JSON.parse(text);
		}
		return await c.req.json();
	} catch (e) {
		if (e instanceof PayloadTooLargeError) throw e;
		throw new ValidationError({ formErrors: ["Request body must be valid JSON"], fieldErrors: {} });
	}
}
