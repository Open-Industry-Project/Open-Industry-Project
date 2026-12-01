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

const HEIGHT = 1.6 // default height of the sensor's window above the floor
const REACH = 0.6 // default arm length, mast centre to sensor

definePart({
  params: {
    mountHeight: { type: 'number', default: HEIGHT, min: 0.5, max: 4, step: 0.05, label: 'Height (m)', desc: 'How high the sensor window is above the floor.' },
    reach: { type: 'number', default: REACH, min: 0.2, max: 2, step: 0.05, label: 'Reach (m)', desc: 'How far the arm holds the sensor out from the mast. Set the stand beside the line with the arm across it.' },
    fanDeg: { type: 'number', default: 40, min: 5, max: 120, step: 1, label: 'Fan angle (°)', group: 'Profile', desc: 'The angle the laser line spreads over. Its width on a surface is twice the distance times the tangent of half this angle.' },
    points: { type: 'number', default: 640, min: 16, max: 4096, step: 1, label: 'Points', group: 'Profile', desc: 'The points across the line in one profile.' },
    rate: { type: 'number', default: 30, min: 0.1, max: 60, step: 0.1, label: 'Rate (Hz)', group: 'Profile', desc: 'The most profiles a second a client of the live link is sent. Nothing is measured while no client asks.' },
    noise: { type: 'number', default: 0.0005, min: 0, max: 0.01, step: 0.0001, label: 'Noise', group: 'Profile', desc: 'The spread of each distance, as a share of it: 0.0005 is half a millimetre at 1 m.' },
  },
  step() {},
})
