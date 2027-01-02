// Keeps the app and the last (encrypted) tasks on the phone so it opens with no signal.
const VERSION = "dd3e1de73909"; // filled in by build.mjs
const SHELL = `shell-${VERSION}`;
const DATA = "data";
const PICTURE = "picture";
const MEDIA = "media"; // app.js clears out updates that are gone
const FILES = ["./", "style.css", "app.js", "swarm.js", "notify.js", "post.js", "rrule.min.js", "manifest.webmanifest", "icon.svg", "icon-180.png", "icon-192.png", "badge.png",
  "fonts/anybody.woff2", "fonts/b612-400.woff2", "fonts/b612-700.woff2"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: "reload" })))).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys()
    .then((ks) => Promise.all(ks.filter((k) => k.startsWith("shell-") && k !== SHELL).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

async function tasks(req) {
  const cache = await caches.open(DATA);
  try {
    const r = await fetch(req, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error(r.status);
    await cache.put("tasks.enc", r.clone());
    return r;
  } catch (err) {
    const old = await cache.match("tasks.enc");
    if (!old) throw err;
    return new Response(await old.blob(), { headers: { "content-type": "application/json", "x-from-cache": "1" } });
  }
}

// The address changes when the picture does, so a saved copy is always right.
async function picture(req) {
  const cache = await caches.open(PICTURE);
  const saved = await cache.match(req);
  if (saved) return saved;
  const r = await fetch(req);
  if (r.ok) {
    for (const old of await cache.keys()) await cache.delete(old);
    await cache.put(req, r.clone());
  }
  return r;
}

// Photos and videos in Updates. Each name belongs to one exact file, so a copy never goes stale.
async function media(req) {
  const cache = await caches.open(MEDIA);
  const saved = await cache.match(req);
  if (saved) return saved;
  const r = await fetch(req);
  if (r.ok) await cache.put(req, r.clone()).catch(() => {}); // the phone may be full
  return r;
}

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin) return;
  if (url.pathname.endsWith("/tasks.enc")) return e.respondWith(tasks(e.request));
  if (url.pathname.endsWith("/opening.enc")) return e.respondWith(picture(e.request));
  if (url.pathname.includes("/media/")) return e.respondWith(media(e.request));
  e.respondWith(caches.open(SHELL).then(async (c) =>
    (await c.match(e.request.mode === "navigate" ? "./" : e.request, { ignoreSearch: true })) || fetch(e.request)));
});

// ---- Notifications ---------------------------------------------------------

// Something is always shown, because phones cut off apps that stay silent.
self.addEventListener("push", (e) => {
  let m = {};
  try { m = e.data.json(); } catch { /* shown as a plain notification */ }
  e.waitUntil(self.registration.showNotification(m.title || "Orynth", {
    body: m.body || "Open the app to see what's new.", tag: m.tag, icon: "icon-192.png", badge: "badge.png", data: { view: m.view },
  }));
});
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const { view } = e.notification.data || {};
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((open) => {
    if (!open.length) return self.clients.openWindow(view ? `./?view=${view}` : "./");
    if (view) open[0].postMessage({ view });
    return open[0].focus();
  }));
});
