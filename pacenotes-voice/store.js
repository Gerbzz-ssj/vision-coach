import { DB, KEY } from './config.js';

// Saved on the phone: notes (with their recordings) and map tiles, in IndexedDB; settings in localStorage.
let opened;
const open = () => opened ??= new Promise((ok, no) => {
  const r = indexedDB.open(DB, 1);
  r.onupgradeneeded = () => { r.result.createObjectStore('notes', { keyPath: 'id' }); r.result.createObjectStore('tiles', { keyPath: 'key' }); };
  r.onsuccess = () => ok(r.result);
  r.onerror = () => no(r.error);
});
const run = async (name, mode, f) => {
  const db = await open();
  return new Promise((ok, no) => {
    const tx = db.transaction(name, mode), q = f(tx.objectStore(name));
    tx.oncomplete = () => ok(q.result);
    tx.onerror = tx.onabort = () => no(tx.error ?? new Error('Storage is full or blocked'));
  });
};
export const db = {
  all: n => run(n, 'readonly', s => s.getAll()),
  get: (n, k) => run(n, 'readonly', s => s.get(k)),
  keys: n => run(n, 'readonly', s => s.getAllKeys()),
  put: (n, v) => run(n, 'readwrite', s => s.put(v)),
  del: (n, k) => run(n, 'readwrite', s => s.delete(k)),
};
export const settings = Object.assign({ lead: 4, delay: 0.4, plain: false, unit: 'ft', gentlest: 6, signs: true, camera: false, listen: true, hills: true, camView: false, places: [], voice: '', rate: 1.1, fov: 65 },
  (() => { try { return JSON.parse(localStorage.getItem(KEY)) ?? {}; } catch { return {}; } })());
export const saveSettings = () => { try { localStorage.setItem(KEY, JSON.stringify(settings)); } catch {} };
