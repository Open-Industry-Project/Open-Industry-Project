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

const r8 = (n) => (Math.abs(n) < 1e-9 ? 0 : +n.toFixed(8))
const DEG = Math.PI / 180

const HEIGHT = 2 // default lens height above the floor
const REACH = 0.6 // default arm length, mast centre to lens
const BASE = [0.4, 0.02, 0.4] // the floor plate
const MAST = 0.06 // square mast section
const ARM = 0.05 // square arm section
const BODY = [0.07, 0.07, 0.11] // the camera body, its lens pointing down from its underside
const LENS_R = 0.022
const LENS_H = 0.03
const GRAY = [0.18, 0.18, 0.19]
const BLACK = [0.02, 0.02, 0.02]

definePart({
  manifest: {
    id: 'oip.vision-camera',
    name: 'Vision Camera',
    category: 'Devices',
  },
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
  rig() {
    const up = (scale, add = 0) => ({ axis: 1, param: 'mountHeight', scale, add })
    const ARM_Y = r8(LENS_H + BODY[1] + ARM / 2) // the arm's centre above the lens
    return {
      links: [
        { name: 'base', shape: { kind: 'box', size: BASE }, offset: [0, BASE[1] / 2, 0], color: GRAY },
        // the mast runs from the floor to the arm's centre
        { name: 'mast', shape: { kind: 'box', size: [MAST, HEIGHT + ARM_Y, MAST], sizeParams: [up(1, ARM_Y)] }, offset: [0, r8((HEIGHT + ARM_Y) / 2), 0], offsetParams: [up(0.5, r8(ARM_Y / 2))], color: GRAY },
        {
          name: 'arm',
          shape: { kind: 'box', size: [ARM, ARM, REACH + MAST / 2], sizeParams: [{ axis: 2, param: 'reach', add: MAST / 2 }] },
          offset: [0, HEIGHT + ARM_Y, r8(REACH / 2 + MAST / 4)],
          offsetParams: [up(1, ARM_Y), { axis: 2, param: 'reach', scale: 0.5, add: MAST / 4 }],
          color: GRAY,
        },
        { name: 'head', shape: { kind: 'frame' }, offset: [0, HEIGHT, REACH], offsetParams: [up(1), { axis: 2, param: 'reach' }] },
        // the camera tilts on the `tilt` joint, about the arm's cross axis, set by `tiltDeg`
        { name: 'gimbal', parent: 'head', shape: { kind: 'frame' }, offset: [0, r8(LENS_H + BODY[1] / 2), 0] },
        { name: 'body', parent: 'gimbal', shape: { kind: 'box', size: BODY }, offset: [0, 0, 0], color: BLACK },
        { name: 'lens', parent: 'gimbal', shape: { kind: 'cylinder', radius: LENS_R, height: LENS_H }, offset: [0, r8(-BODY[1] / 2 - LENS_H / 2), 0], color: BLACK, collision: 'none' },
        // the camera at the lens face, its +Z turned down (Rx 90° takes +Z to -Y)
        {
          name: 'eye',
          parent: 'gimbal',
          shape: { kind: 'frame' },
          offset: [0, r8(-BODY[1] / 2 - LENS_H), 0],
          rotation: [r8(90 * DEG), 0, 0],
          camera: { fovDeg: 60, width: 640, height: 480, fps: 15, near: 0.05, far: 50, fovParam: 'fovDeg', widthParam: 'resX', heightParam: 'resY', fpsParam: 'fps', depthParam: 'depth', noise: 0.001 },
        },
      ],
      joints: [{ name: 'tilt', link: 'gimbal', type: 'revolute', axis: [1, 0, 0], min: r8(-60 * DEG), max: r8(60 * DEG), rest: { param: 'tiltDeg', scale: r8(DEG) } }],
      // the stand's origin is the mast, and the arm reaches out along +Z
      // the box follows the height and the reach, as the links do
      bounds: {
        length: BASE[0],
        width: r8(BASE[2] / 2 + REACH + BODY[2] / 2),
        centerZ: r8((REACH + BODY[2] / 2 - BASE[2] / 2) / 2),
        top: r8(HEIGHT + ARM_Y + ARM / 2),
        params: [
          { field: 'width', param: 'reach', add: r8(BASE[2] / 2 + BODY[2] / 2) },
          { field: 'centerZ', param: 'reach', scale: 0.5, add: r8((BODY[2] / 2 - BASE[2] / 2) / 2) },
          { field: 'top', param: 'mountHeight', add: r8(ARM_Y + ARM / 2) },
        ],
      },
    }
  },
  // the tilt is held where the param sets it: the host mirrors it at rest (the joint's `rest`), the run from here
  react(ctx) {
    ctx.joints.tilt = ctx.params.tiltDeg * DEG
  },
})
