"use strict";
// The shareable link page's service worker, so phones can install it as an app. It never caches link.json, so the installed
// app always looks up the current Model Chat address; the page itself is network-first, with a saved copy only for when the
// phone has no network (the page then says it couldn't load the link). Requests to Model Chat itself never pass through here.
const CACHE = "model-chat-link-v1";
const PAGE = ["./", "index.html", "forward.js", "manifest.webmanifest", "icon-192.png"];

self.addEventListener("install", event => {
  event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(PAGE)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(key => key !== CACHE).map(key => caches.delete(key)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", event => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET" || url.origin !== self.location.origin || url.pathname.endsWith("/link.json")) return;
  event.respondWith(fetch(event.request).then(response => {
    if (response.ok && response.type === "basic") {
      const copy = response.clone();
      event.waitUntil(caches.open(CACHE).then(cache => cache.put(event.request, copy)));
    }
    return response;
  }).catch(() => caches.match(event.request, { ignoreSearch: true }).then(hit => hit || caches.match("index.html"))));
});
