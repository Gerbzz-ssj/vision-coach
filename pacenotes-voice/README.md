# Pace Notes Voice

A separate copy of `../pacenotes` with hands-free marking: say "mark" to flag a spot, or "mark, left six" to
flag and name it. It has its own storage, so the two apps don't share notes (use Back up and Restore).

A rally-style co-driver that runs in the phone's browser. It works out the road ahead from GPS and
OpenStreetMap, grades the corners, and speaks each call early enough to finish before you get there.
**A driving aid, not a safety system.** Maps can be wrong. Keep to the speed limit.

* `road.js`: road matching, corner grading, call timing. No browser code. Test with `node --test`.
* `eyes.js`, `worker.js`: camera. Pins stop signs and lights the map lacks; calls people, bikes and animals in the road.
* `ears.js`, `ears-worker.js`, `mic-worklet.js`: listen for "mark" and pace-note words, on the phone. The word list is `ears/words.json`.
* `maps.js`: road data, saved on the phone. `audio.js`: voice and recordings. `store.js`: storage. `app.js`: screens.
* Bump `VERSION` in `sw.js` with every release, or phones keep the old copy.

Grades by tightest radius: 1 under 18 m, 2 under 32, 3 under 55, 4 under 90, 5 under 150, 6 above that.

Road data © OpenStreetMap contributors (ODbL), including `data/dragon.json`. YOLO11n by Ultralytics (AGPL-3.0).
Speech model: sherpa-onnx KWS zipformer, gigaspeech 3.3M (Apache-2.0).
