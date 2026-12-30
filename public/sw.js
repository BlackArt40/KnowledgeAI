/* KnowledgeAI Service Worker — retired on mainline (PWA lives on `appendix`).
 *
 * Self-cleaning stub, NOT an offline cache worker:
 *  - no fetch handler: every navigation and /api request always hits the live
 *    origin (a cached page can never mask a stopped server during a demo);
 *  - activate clears only KnowledgeAI's historical SW cache namespaces
 *    (p5-1-* / v<digits>-*) and unregisters this worker for all clients.
 */
const LEGACY_CACHE_RE = /^(?:p5-1-|v\d)/;

self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    try {
      const keys = await caches.keys();
      await Promise.all(keys.filter((k) => LEGACY_CACHE_RE.test(k)).map((k) => caches.delete(k)));
    } catch {
      // cache API unavailable: unregister regardless
    }
    try {
      await self.registration.unregister();
    } finally {
      await self.clients.claim();
    }
  })());
});
