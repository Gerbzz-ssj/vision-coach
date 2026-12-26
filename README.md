# Vision Coach (web app)

Eco-driving coach that runs in the phone's browser. It watches the car ahead with the camera and says
**LIFT · COAST** when lifting early would save you a brake. **Not a safety system.**

Everything runs on the phone: `sw.js` saves the app, the detector and the runtime (about 25 MB) for
offline use, and no video leaves the device. It needs an https address for the first visit.

* `core.js`: tracking, distance, coaching. Test with `npm test`.
* `worker.js`: YOLO11n through ONNX Runtime Web. `app.js`: camera, sensors, screen.
* Bump `VERSION` in `sw.js` with every release, or phones keep the old copy.

YOLO11n is by Ultralytics (AGPL-3.0). ONNX Runtime is MIT.
