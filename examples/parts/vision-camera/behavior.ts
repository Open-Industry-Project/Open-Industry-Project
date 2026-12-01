// Vision Camera — an overhead industrial camera on a floor stand, for a vision program outside the app. The `eye`
// link carries a `camera` (RigLink.camera): the host renders the scene from there, without the editor's overlays,
// and serves the pictures on the live link (docs/live-link.md, "Cameras"), where OpenCV or any other vision stack
// reads them. With `depth` on it is a depth camera: millimetres a pixel. What the program finds goes back to the PLC the usual way: MQTT, OPC UA or the live link's writes.
//
// The part draws a stand: a base plate, a mast `mountHeight` tall, an arm reaching `reach` over the line, and the
// camera at its end looking straight down, tilted by `tiltDeg` toward the mast. Rotate the part to aim the arm.
// Part-local metres: +Z is the arm, y 0 the floor.
//
// This is the part's source. `npm run build-parts` writes behavior.ts (this script as the app ships it, with
// `manifest` / `rig()` left out) and rig.json (the manifest, with the rig compiled from rig()).

const DEG = Math.PI / 180

const HEIGHT = 2 // default lens height above the floor
const REACH = 0.6 // default arm length, mast centre to lens

definePart({
  params: {
    mountHeight: { type: 'number', default: HEIGHT, min: 0.5, max: 6, step: 0.05, label: 'Height (m)', desc: 'How high the lens is above the floor.' },
    reach: { type: 'number', default: REACH, min: 0.2, max: 2, step: 0.05, label: 'Reach (m)', desc: 'How far the arm holds the camera out from the mast. Rotate the part to aim the arm over the line.' },
    tiltDeg: { type: 'number', default: 0, min: -60, max: 60, step: 1, label: 'Tilt (°)', desc: 'The camera looks straight down at 0. A positive tilt turns the view toward the mast.' },
    fovDeg: { type: 'number', default: 60, min: 5, max: 120, step: 1, label: 'Field of view (°)', group: 'Camera', desc: 'The vertical field of view.' },
    resX: { type: 'number', default: 640, min: 16, max: 4096, step: 1, label: 'Width (px)', group: 'Camera', desc: 'The width of each picture, in pixels.' },
    resY: { type: 'number', default: 480, min: 16, max: 4096, step: 1, label: 'Height (px)', group: 'Camera', desc: 'The height of each picture, in pixels.' },
    fps: { type: 'number', default: 15, min: 0.1, max: 60, step: 0.1, label: 'Frame rate (fps)', group: 'Camera', desc: 'The most pictures a second a client of the live link is sent. Nothing is rendered while no client asks.' },
    depth: { type: 'boolean', default: false, label: 'Depth camera', group: 'Camera', desc: 'Each pixel is the distance along the view, in millimetres (a 16-bit PNG), as a stereo or time-of-flight camera gives it, with 1 mm a metre of grain.' },
  },
  // the tilt is held where the param sets it: the host mirrors it at rest (the joint's `rest`), the run from here
  react(ctx) {
    ctx.joints.tilt = ctx.params.tiltDeg * DEG
  },
})
