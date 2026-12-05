/*
    quickLLM - Quick local LLM inference via a web-browser
    (C) Quartermaster, 2026

    sw.js
    Service worker for offline app assets and the pinned Kiln runtime.
*/

const APP_CACHE = "quickllm-app-v16";
const RUNTIME_CACHE = "quickllm-runtime-v1";
const KILN_URL = "https://erdemozkan.github.io/kiln/0.3.0/kiln-webgpu.js";
const PYODIDE_ASSETS = new URL("./vendor/pyodide/", self.location.href).href;
const VENDOR_ASSETS = "./vendor/assets.json";
const APP_FILES = [
  "./", "./index.html", "./icons.svg", "./css/main.css", "./default.md", "./models.json", "./python.html",
  "./resources/fire.gif", "./resources/fire.png", "./resources/quickllm.png",
  "./js/app.js", "./js/models.js", "./js/storage.js", "./js/markdown.js", "./js/analytics.js",
  "./js/reply-animation.js", "./js/transcript-scroll.js", "./js/thinking.js",
  "./js/tools.js", "./js/python-worker.js", "./js/zip.js", "./wasm/kiln_bridge.wasm",
];

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(APP_CACHE);
    const manifest = await fetch(VENDOR_ASSETS, { cache: "no-cache" });
    if (!manifest.ok) throw new Error("Vendor asset manifest unavailable.");
    const vendor_files = (await manifest.json()).map((file) => "./vendor/" + file);
    await cache.addAll([...APP_FILES, ...vendor_files]);
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) {
      if (name.startsWith("quickllm-app-") && name !== APP_CACHE) await caches.delete(name);
    }
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  const same_origin = new URL(request.url).origin === self.location.origin;
  if (request.method !== "GET" || (!same_origin && request.url !== KILN_URL)) return;
  event.respondWith((async () => {
    const cache = await caches.open(same_origin ? APP_CACHE : RUNTIME_CACHE);
    if (!same_origin || request.url.startsWith(PYODIDE_ASSETS)) {
      const hit = await cache.match(request);
      if (hit) return hit;
    }
    try {
      const response = await fetch(request);
      if (response.ok) await cache.put(request, response.clone()).catch(() => {});
      return response;
    } catch {
      const hit = await cache.match(request);
      if (hit) return hit;
      if (request.mode === "navigate") return (await cache.match("./index.html")) ?? Response.error();
      return Response.error();
    }
  })());
});
