// Guarda els fitxers de l'app al mòbil perquè funcioni sense internet.
// Quan es publiqui una versió nova, cal canviar el número de VERSIO.
const VERSIO = 'biblioteca-v20';
const FITXERS = ['./', 'index.html', 'estil.css?v=17', 'app.js?v=17', 'jszip.min.js?v=17', 'manifest.json', 'icona-192.png', 'icona-512.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSIO).then(c => c.addAll(FITXERS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(claus => Promise.all(claus.filter(k => k !== VERSIO).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

// Primer prova internet (per tenir sempre la versió més nova); si no n'hi ha, fa servir la còpia guardada.
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET' || !e.request.url.startsWith(self.location.origin)) return;
  e.respondWith(
    fetch(e.request, { cache: e.request.mode === 'navigate' ? 'no-store' : 'no-cache' })
      .then(r => { const copia = r.clone(); caches.open(VERSIO).then(c => c.put(e.request, copia)); return r; })
      .catch(() => caches.match(e.request, { ignoreSearch: true }))
  );
});
