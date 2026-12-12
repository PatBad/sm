// Network first, so a new version is picked up as soon as the phone is online;
// the cached copy only opens the app when there's no signal. API calls and the
// relay are never cached.
const CACHE = "sm-shell-v6";
const SHELL = ["./", "index.html", "app.css?v=6", "app.js?v=6", "prompts.js?v=6", "../relay.js?v=6", "manifest.webmanifest", "icon-192.png"];

self.addEventListener("install", e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener("fetch", e => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin) return;
  e.respondWith(
    // "no-cache" makes the browser check with GitHub every time instead of
    // trusting its 10-minute HTTP cache, so updates arrive straight away.
    fetch(e.request, { cache: "no-cache" }).then(res => {
      const copy = res.clone();
      caches.open(CACHE).then(c => c.put(e.request, copy));
      return res;
    }).catch(() => caches.match(e.request))
  );
});
