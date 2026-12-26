# Pace Notes Voice

A separate copy of `../pacenotes` with hands-free marking: say "mark" to flag a spot, or "mark, left six" to
flag and name it. It has its own storage, so the two apps don't share notes (use Back up and Restore).

A rally-style co-driver that runs in the phone's browser. It works out the road ahead from GPS and
OpenStreetMap, grades the corners, and speaks each call early enough to finish before you get there.
**A driving aid, not a safety system.** Maps can be wrong. Keep to the speed limit.

* `road.js`: road matching, corner grading, call timing. No browser code. Test with `node --test`.
* `route.js`: destination mode. Search (Nominatim, Photon), route (OSRM), turn-by-turn words, and the route as a road ahead.
* `hills.js`: crests, dips and steep hills from elevation squares (Terrain Tiles on AWS).
* `vision.js`, `worker.js`, `look.js`, `eyes.js`: camera. Lane and road edges, bends the map lacks, road signs, traffic
  lights, cones and things in the road. Vehicles, people and animals are ignored. It times 2, 3, 4 and 6 threads on
  first use and keeps the fastest.
* `ears.js`, `ears-worker.js`, `mic-worklet.js`: listen for "mark" and pace-note words, on the phone. The word list is `ears/words.json`.
* This code is shared: edit `pacenotes-voice/`, then run `node tools/sync.mjs`.
* `maps.js`: road data, saved on the phone. `audio.js`: voice and recordings. `store.js`: storage. `app.js`: screens.
* Bump `VERSION` in `sw.js` with every release, or phones keep the old copy.

Grades by tightest radius: 1 under 18 m, 2 under 32, 3 under 55, 4 under 90, 5 under 150, 6 above that.

Road data © OpenStreetMap contributors (ODbL), including `data/dragon.json`. Routes by OSRM.
Camera models in `../models`: `road.onnx` is YOLOP (MIT) cut down to its road and lane outputs; `yolo11n` finds traffic lights and stop signs; `signs.onnx` is YOLOE-26n by
Ultralytics (AGPL-3.0) cut down to signs, lights, cones, barriers and debris; `reader.onnx` was trained here on sign artwork
from mapillary_sprite_source (MIT).
Speech model: sherpa-onnx KWS zipformer, gigaspeech 3.3M (Apache-2.0).
