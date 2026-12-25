// Request-scoped rate-limiter capability attached to a service context out-of-band, so
// services can use the existing RATE_LIMITER Durable Object counters (e.g. push
// coalescing) without raw env/secrets riding on ServiceCtx/PluginContext (PROJ-928).
// The WeakMap itself is module-private; callers only get the narrow bump function.

export type RateLimitBumper = (key: string, windowSecs: number) => Promise<number>;

const contextRateLimiters = new WeakMap<object, RateLimitBumper>();

export function registerRateLimiter(ctx: object, bump: RateLimitBumper): void {
	contextRateLimiters.set(ctx, bump);
}

export function rateLimiterFor(ctx: object): RateLimitBumper | undefined {
	return contextRateLimiters.get(ctx);
}
