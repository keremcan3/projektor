// Source service worker for the built `dist/sw.js`.
//
// Built with vite-plugin-pwa's `injectManifest` strategy (see astro.config.mjs).
// Workbox replaces `self.__WB_MANIFEST` with the precache manifest at build time.
//
// Cache rules carried over from the previous generateSW configuration, and asserted
// against the built worker by scripts/assert-sw.mjs:
//   - no HTML in the precache and no navigation route/fallback (PROJ-430: Cloudflare
//     Access must see real navigations so an expired session can be re-challenged)
//   - /api and /mcp are NetworkOnly — never cached
//   - the precache payload stays within the assert-sw budget
//   - an update activates the new worker and claims clients (registerType: 'autoUpdate')
// Push and notificationclick handlers live in utils/push.ts so they are unit-testable
// without a browser worker.
// Import the submodules directly rather than each package barrel: the barrel pulls in
// Workbox's navigation-fallback helpers, whose bundled code trips the PROJ-430 guard in
// scripts/assert-sw.mjs even when this worker never registers a navigation route.
import { clientsClaim } from "workbox-core/clientsClaim";
import { cleanupOutdatedCaches } from "workbox-precaching/cleanupOutdatedCaches";
import { precacheAndRoute } from "workbox-precaching/precacheAndRoute";
import { registerRoute } from "workbox-routing/registerRoute";
import { NetworkOnly } from "workbox-strategies/NetworkOnly";
import { installPushHandlers, type PushServiceWorkerScope } from "./utils/push";

type PrecacheManifest = Parameters<typeof precacheAndRoute>[0];

declare let self: PushServiceWorkerScope & {
	__WB_MANIFEST: PrecacheManifest;
	skipWaiting(): Promise<void>;
};

// This is what vite-plugin-pwa injected into the previous generateSW build for
// registerType: 'autoUpdate' (with injectRegister: null). Keep it explicit now that the
// worker is ours, or update activation stalls behind open tabs.
void self.skipWaiting();
clientsClaim();

cleanupOutdatedCaches();
precacheAndRoute(self.__WB_MANIFEST);

// PROJ-430: API and MCP traffic must always reach the network. NetworkOnly also rejects
// the request rather than returning a stale or fabricated response if the network fails.
registerRoute(/^\/(?:api|mcp)\//, new NetworkOnly());

installPushHandlers(self);
