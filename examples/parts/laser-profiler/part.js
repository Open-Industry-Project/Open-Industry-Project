// Laser Profiler — a laser line profiler (a Gocator or a Z-Trak, say) on a floor stand, for an inspection program
// outside the app. The `laser` link carries a `profile` (RigLink.profile): the host measures the line where the laser
// fan meets the scene, parts and cargo alike, and serves the profiles on the live link (docs/live-link.md,
// "Profiles"), where the program stacks them into a height map as cargo passes under it. What it finds (a box's
// height and width, a missing lid, a skewed case) goes back to the PLC the usual way: MQTT, OPC UA or the live link.
//
// The part draws a stand: a base plate, a mast `mountHeight` tall and an arm reaching `reach` over the line, with the
// sensor at its end looking straight down. The laser fans along the arm, so with the stand beside a conveyor and the
// arm across it the line spans the belt. Part-local metres: +Z is the arm, y 0 the floor.
//
// This is the part's source. `npm run build-parts` writes behavior.ts (this script as the app ships it, with
// `manifest` / `rig()` left out) and rig.json (the manifest, with the rig compiled from rig()).

const r8 = (n) => (Math.abs(n) < 1e-9 ? 0 : +n.toFixed(8))
const DEG = Math.PI / 180

const HEIGHT = 1.6 // default height of the sensor's window above the floor
const REACH = 0.6 // default arm length, mast centre to sensor
const BASE = [0.4, 0.02, 0.4] // the floor plate
const MAST = 0.06 // square mast section
const ARM = 0.05 // square arm section
const BODY = [0.06, 0.1, 0.2] // the sensor body, long along the fan, its window on its underside
const GRAY = [0.18, 0.18, 0.19]
const BLUE = [0.05, 0.22, 0.45]

definePart({
  manifest: {
    id: 'oip.laser-profiler',
    name: 'Laser Profiler',
    category: 'Devices',
  },
  params: {
    mountHeight: { type: 'number', default: HEIGHT, min: 0.5, max: 4, step: 0.05, label: 'Height (m)', desc: 'How high the sensor window is above the floor.' },
    reach: { type: 'number', default: REACH, min: 0.2, max: 2, step: 0.05, label: 'Reach (m)', desc: 'How far the arm holds the sensor out from the mast. Set the stand beside the line with the arm across it.' },
    fanDeg: { type: 'number', default: 40, min: 5, max: 120, step: 1, label: 'Fan angle (°)', group: 'Profile', desc: 'The angle the laser line spreads over. Its width on a surface is twice the distance times the tangent of half this angle.' },
    points: { type: 'number', default: 640, min: 16, max: 4096, step: 1, label: 'Points', group: 'Profile', desc: 'The points across the line in one profile.' },
    rate: { type: 'number', default: 30, min: 0.1, max: 60, step: 0.1, label: 'Rate (Hz)', group: 'Profile', desc: 'The most profiles a second a client of the live link is sent. Nothing is measured while no client asks.' },
    noise: { type: 'number', default: 0.0005, min: 0, max: 0.01, step: 0.0001, label: 'Noise', group: 'Profile', desc: 'The spread of each distance, as a share of it: 0.0005 is half a millimetre at 1 m.' },
  },
  rig() {
    const up = (scale, add = 0) => ({ axis: 1, param: 'mountHeight', scale, add })
    const ARM_Y = r8(BODY[1] + ARM / 2) // the arm's centre above the window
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
        // `head` is the window's centre, under the arm's end
        { name: 'head', shape: { kind: 'frame' }, offset: [0, HEIGHT, REACH], offsetParams: [up(1), { axis: 2, param: 'reach' }] },
        { name: 'body', parent: 'head', shape: { kind: 'box', size: BODY }, offset: [0, r8(BODY[1] / 2), 0], color: BLUE },
        // the laser: Ry -90° takes the link's +X (the fan) to the arm's +Z, then Rx 90° turns its +Z (the beam) down
        { name: 'mount', parent: 'head', shape: { kind: 'frame' }, offset: [0, 0, 0], rotation: [0, r8(-90 * DEG), 0] },
        {
          name: 'laser',
          parent: 'mount',
          shape: { kind: 'frame' },
          offset: [0, 0, 0],
          rotation: [r8(90 * DEG), 0, 0],
          profile: { fanDeg: 40, points: 640, rate: 30, near: 0.05, far: 4, noise: 0.0005, fanParam: 'fanDeg', pointsParam: 'points', rateParam: 'rate', noiseParam: 'noise' },
        },
      ],
      joints: [],
      // the stand's origin is the mast, and the arm reaches out along +Z; the box follows the height and the reach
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
  step() {},
})
