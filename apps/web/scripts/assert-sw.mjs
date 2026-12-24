// Asserts the *built* service worker, not the config.
//
// PROJ-430 was caused by a Workbox default that the config never mentions:
// vite-plugin-pwa hard-codes navigateFallback: 'index.html' and merges with
// Object.assign, so the generated sw.js can register a cache-first navigation route
// that no line of astro.config.mjs asked for. That is only visible after a build,
// which is why this runs as a post-build step rather than as a vitest case (CI runs
// the unit tests before the build, so a dist-reading test would just skip).
//
// PROJ-431 adds the precache budget: the install payload had grown to 4.17 MiB of
// mostly lazy vendor chunks.
import { readFileSync, existsSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const dist = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist');
const swPath = join(dist, 'sw.js');

const PRECACHE_BUDGET_BYTES = 1024 * 1024;

const failures = [];
const notes = [];

if (!existsSync(swPath)) {
  console.error(`assert-sw: ${swPath} not found — run the build first.`);
  process.exit(1);
}

const sw = readFileSync(swPath, 'utf8');

// ── PROJ-430 invariants ──────────────────────────────────────────────────────
// Navigations must reach the network, or Cloudflare Access can never re-challenge
// an expired session and the app reload-loops.
//
// With injectManifest the Workbox runtime is bundled into sw.js itself, and
// PrecacheController carries a method named createHandlerBoundToURL. That method is
// harmless on its own; what matters is that no NavigationRoute is registered and that
// nothing binds a URL into a navigation fallback handler. A generateSW fallback shows up
// as `new NavigationRoute(createHandlerBoundToURL("index.html"))`; the authored worker
// (src/sw.ts, checked by the web unit tests too) registers no navigation route at all.
if (sw.includes('NavigationRoute')) {
  failures.push(
    `sw.js contains NavigationRoute: navigations would be answered from cache. ` +
      `See PROJ-430 — this caused an all-night reload loop. If reintroducing an ` +
      `offline shell deliberately, it must be NetworkFirst with ` +
      `cacheableResponse: { statuses: [200] } so Access's login redirect is never cached.`,
  );
}
if (/createHandlerBoundToURL\(\s*["'`]/.test(sw)) {
  failures.push(
    'sw.js binds a navigation fallback with createHandlerBoundToURL(...): ' +
      'navigations would be answered from cache. See PROJ-430.',
  );
}

if (!sw.includes('NetworkOnly')) {
  failures.push('sw.js has no NetworkOnly handler — /api and /mcp must never be cached.');
}
if (!/\/\^\\\/\(\?:api\|mcp\)\\\//.test(sw)) {
  failures.push('sw.js has no /^\\/(?:api|mcp)\\// route — API traffic may be cached.');
}

// ── Web Push handlers (task 06 / #613) ───────────────────────────────────────
// The worker owns push delivery and notification clicks. The generic copy is asserted
// here because a regression to a title/project/comment in the built worker would leak
// private content to the lock screen.
if (!/addEventListener\(\s*["']push["']/.test(sw)) {
  failures.push('sw.js has no push event listener — Web Push notifications cannot be shown.');
}
if (!/addEventListener\(\s*["']notificationclick["']/.test(sw)) {
  failures.push('sw.js has no notificationclick listener — clicking a notification cannot open the issue.');
}
if (!sw.includes('showNotification')) {
  failures.push('sw.js never calls showNotification — a push event would do nothing.');
}
if (!sw.includes('projektor-issue:')) {
  failures.push(
    'sw.js is missing the stable per-issue notification tag — repeated pushes would stack.',
  );
}
for (const text of ['New activity', 'You have a new assignment', 'You have a new reply']) {
  if (!sw.includes(text)) {
    failures.push(`sw.js is missing the generic notification text ${JSON.stringify(text)}.`);
  }
}

// ── PROJ-431 precache budget ─────────────────────────────────────────────────
// Workbox emits either the minified generateSW shape `url:"_astro/foo.js",revision:...`
// or injectManifest's JSON shape `{"revision":"…","url":"manifest.json"}`. Entries are
// relative URLs in both, so match the key with optional quotes and a quoted value.
const urls = [
  ...new Set([...sw.matchAll(/["']?url["']?\s*:\s*["']([^"']+)["']/g)].map((m) => m[1])),
];
if (urls.length === 0) {
  failures.push(
    'could not parse any precache entries out of sw.js — the manifest format changed, ' +
      'so the budget check below is not actually checking anything. Fix the parser.',
  );
}
if (sw.includes('__WB_MANIFEST')) {
  failures.push(
    'sw.js still contains __WB_MANIFEST — the precache manifest was not injected, ' +
      'so nothing would be precached.',
  );
}
let total = 0;
const entries = [];
for (const u of urls) {
  const p = join(dist, u.replace(/^\//, ''));
  if (!existsSync(p)) continue;
  const size = statSync(p).size;
  total += size;
  entries.push({ u, size });
}

if (urls.some((u) => u.endsWith('.html'))) {
  failures.push('sw.js precaches HTML — navigations must reach the network (PROJ-430).');
}

entries.sort((a, b) => b.size - a.size);
notes.push(
  `precache: ${entries.length} entries, ${(total / 1024 / 1024).toFixed(2)} MiB ` +
    `(budget ${(PRECACHE_BUDGET_BYTES / 1024 / 1024).toFixed(2)} MiB)`,
);
for (const e of entries.slice(0, 5)) {
  notes.push(`  ${(e.size / 1024).toFixed(1).padStart(8)} KiB  ${e.u}`);
}

if (total > PRECACHE_BUDGET_BYTES) {
  failures.push(
    `precache is ${(total / 1024 / 1024).toFixed(2)} MiB, over the ` +
      `${(PRECACHE_BUDGET_BYTES / 1024 / 1024).toFixed(2)} MiB budget. Only chunks statically ` +
      `reachable from an entry are meant to be in here — see collectLazyOnlyChunks in ` +
      `astro.config.mjs. If a heavy chunk above is genuinely eager, it wants splitting behind ` +
      `a dynamic import rather than a bigger budget.`,
  );
}

for (const n of notes) console.log(`assert-sw: ${n}`);
if (failures.length) {
  for (const f of failures) console.error(`assert-sw: FAIL — ${f}`);
  process.exit(1);
}
console.log('assert-sw: OK');
