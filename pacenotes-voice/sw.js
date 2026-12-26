// Keeps the whole app on the phone. Change VERSION with every release.
const VERSION = 'pnv-1';
const FILES = ['./', 'index.html', 'style.css', 'app.js', 'road.js', 'eyes.js', 'maps.js', 'store.js', 'audio.js', 'worker.js', 'ears.js', 'ears-worker.js', 'mic-worklet.js', 'ears/words.json', 'ears/encoder.onnx', 'ears/decoder.onnx', 'ears/joiner.onnx', 'manifest.webmanifest', 'icon-180.png', 'icon-512.png', 'data/dragon.json',
  '../core.js', '../models/yolo11n_256x416.onnx', '../ort/ort.wasm.min.mjs', '../ort/ort-wasm-simd-threaded.mjs', '../ort/ort-wasm-simd-threaded.wasm'];

self.addEventListener('install', e => e.waitUntil(caches.open(VERSION).then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'reload' })))).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('pnv-') && k !== VERSION).map(k => caches.delete(k)))).then(() => self.clients.claim())));
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith((async () => {
    const url = e.request.url.replace('/pacenotes-voice/ort/', '/ort/');        // see worker.js
    const r = await (await caches.open(VERSION)).match(url, { ignoreSearch: true }) ?? await fetch(url === e.request.url ? e.request : url), headers = new Headers(r.headers);
    headers.set('Cross-Origin-Opener-Policy', 'same-origin');
    headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
    headers.set('Cross-Origin-Resource-Policy', 'same-origin');
    return new Response(r.body, { status: r.status, statusText: r.statusText, headers });
  })());
});
