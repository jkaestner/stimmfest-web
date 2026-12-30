// Erst Netz (damit Updates sofort ankommen), sonst die gespeicherte Fassung. „no-cache“: beim Server nachfragen,
// statt bis zu 10 Minuten die Kopie im Browser-Zwischenspeicher zu nehmen (GitHub Pages erlaubt das).
const CACHE = 'stimmfest-prototyp', FILES = ['./', 'app.js', 'score.js', 'recording.js', 'recording-worker.js', 'ear.js', 'capture-worklet.js', 'pitch-worker.js', 'manifest.webmanifest', 'icon-180.png', 'icon-512.png', 'icon-192.png',
  ...[38, 42, 46, 50, 54, 58, 62, 66, 70, 74, 78, 84].map(r => `klavier/${r}.m4a`)];
self.addEventListener('install', e => e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', e => {
  // Android „Teilen“ → Stimmfest: Dateien zwischenspeichern, dann die App öffnen, die sie importiert
  if (e.request.method === 'POST' && new URL(e.request.url).pathname.endsWith('/share')) {
    e.respondWith((async () => {
      const files = (await e.request.formData()).getAll('files').filter(f => f && f.name !== undefined);
      const inbox = await caches.open('stimmfest-share');
      for (const k of await inbox.keys()) await inbox.delete(k);
      await Promise.all(files.map((f, i) => inbox.put(`share-inbox/${i}`, new Response(f, { headers: { 'X-Name': encodeURIComponent(f.name || `Stück ${i + 1}.mxl`) } }))));
      return Response.redirect('./?geteilt=' + files.length, 303);
    })());
    return;
  }
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith(fetch(e.request.url, { cache: 'no-cache' }).then(r => {
    if (r.ok) { const copy = r.clone(); e.waitUntil(caches.open(CACHE).then(c => c.put(e.request, copy))); }
    return r;
  }).catch(async () => (await caches.match(e.request, { ignoreSearch: true })) ?? Response.error()));
});
