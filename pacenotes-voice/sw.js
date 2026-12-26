// Keeps the whole app on the phone. Change VERSION with every release.
const VERSION = 'pnv-4', HERE = '/pacenotes-voice/', EXTRA = ['ears.js', 'ears-worker.js', 'mic-worklet.js', 'ears/words.json', 'ears/encoder.onnx', 'ears/decoder.onnx', 'ears/joiner.onnx'];
const FILES = ['./', 'index.html', 'style.css', 'config.js', 'app.js', 'road.js', 'route.js', 'hills.js', 'eyes.js', 'look.js', 'vision.js', 'worker.js', 'maps.js', 'store.js', 'audio.js', 'manifest.webmanifest', 'icon-180.png', 'icon-512.png', 'data/dragon.json',
  '../core.js', '../ort/ort.wasm.min.mjs', '../ort/ort-wasm-simd-threaded.mjs', '../ort/ort-wasm-simd-threaded.wasm', ...EXTRA];
// The camera models are fetched the first time the camera is used, then kept. Both apps share them.
// Change this name (in both sw.js files) when a model changes.
const MODELS = 'pace-models-2';

self.addEventListener('install', e => e.waitUntil(caches.open(VERSION).then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'reload' })))).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => (k.startsWith(VERSION.replace(/\d+$/, '')) && k !== VERSION) || (k.startsWith('pace-models-') && k !== MODELS)).map(k => caches.delete(k)))).then(() => self.clients.claim())));
async function answer(req) {
  const url = req.url.replace(`${HERE}ort/`, '/ort/');        // see worker.js
  if (/\/models\/(road|signs|reader|yolo11n_256x416)\./.test(url)) {
    const c = await caches.open(MODELS), have = await c.match(url);
    if (have) return have;
    const r = await fetch(url, { cache: 'reload' });
    if (r.ok) await c.put(url, r.clone());
    return r;
  }
  return await (await caches.open(VERSION)).match(url, { ignoreSearch: true }) ?? fetch(url === req.url ? req : url);
}
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith((async () => {
    const r = await answer(e.request), headers = new Headers(r.headers);
    headers.set('Cross-Origin-Opener-Policy', 'same-origin');
    headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
    headers.set('Cross-Origin-Resource-Policy', 'same-origin');
    return new Response(r.body, { status: r.status, statusText: r.statusText, headers });
  })());
});
