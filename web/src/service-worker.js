// Vite supplies RELEASE and APP_SHELL from the final production output.
const scope = self.registration.scope;
const entry = new URL("index.html", scope).href;
const prefix = `wonderswan-rust:app-shell:${scope}:`;
const cacheName = prefix + RELEASE;
const assets = new Map(APP_SHELL.map(([path, integrity]) => [new URL(path, scope).href, integrity]));

function releaseRequest(url) {
  return new Request(url, {
    cache: "reload", mode: "same-origin", redirect: "error", integrity: assets.get(url),
  });
}

self.addEventListener("install", event => {
  // addAll commits the batch only after every response matches this release.
  event.waitUntil(caches.open(cacheName).then(cache => cache.addAll([...assets.keys()].map(releaseRequest))));
});

self.addEventListener("activate", event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys
    .filter(key => key.startsWith(prefix) && key !== cacheName)
    .map(key => caches.delete(key)))));
});

self.addEventListener("fetch", event => {
  if (event.request.method !== "GET") return;
  const url = new URL(event.request.url);
  if (event.request.mode === "navigate") {
    url.search = "";
    if (url.href !== scope && url.href !== entry) return;
    url.href = entry;
  }
  if (!assets.has(url.href)) return;
  // An online cache miss can only use an exact match for the active release.
  event.respondWith(caches.match(url.href, { cacheName }).then(response => response ?? fetch(releaseRequest(url.href))));
});
