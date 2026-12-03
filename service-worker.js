const CACHE_NAME = "savro-scanner-v4";
const APP_FILES = ["./mobile-scanner.html", "./mobile-scanner.js", "./styles.css", "./manifest.webmanifest", "./icons/savro-scanner-192.png", "./icons/savro-scanner-512.png"];
self.addEventListener("install", event => { event.waitUntil(caches.open(CACHE_NAME).then(cache => cache.addAll(APP_FILES))); self.skipWaiting(); });
self.addEventListener("activate", event => { event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(key => key !== CACHE_NAME).map(key => caches.delete(key)))).then(() => self.clients.claim())); });
self.addEventListener("fetch", event => { const url = new URL(event.request.url); if (event.request.method !== "GET" || url.origin !== self.location.origin) return; event.respondWith((async () => {
  const isScript = /\.js(?:$|\?)/i.test(url.pathname);
  if (isScript) {
    try {
      const response = await fetch(event.request, { cache: "no-store" });
      if (response.ok) {
        const copy = response.clone();
        caches.open(CACHE_NAME).then(cache => cache.put(event.request, copy));
      }
      return response;
    } catch {
      return (await caches.match(event.request)) || (await caches.match("./mobile-scanner.html"));
    }
  }
  const cached = await caches.match(event.request);
  if (cached) return cached;
  try {
    const response = await fetch(event.request);
    if (response.ok) {
      const copy = response.clone();
      caches.open(CACHE_NAME).then(cache => cache.put(event.request, copy));
    }
    return response;
  } catch {
    return caches.match("./mobile-scanner.html");
  }
})()); });
