// Shoe Sorter — a sliding-shoe parcel sorter. Aluminium slats run along +X on a chain loop, and each slat carries a
// polymer shoe that slides across it. A shoe waits at the home edge. When it passes an exit's switch point while
// that exit's switch fires, it is switched onto a diagonal guide and slides to the far edge as it travels.
// The switched shoes form a moving diagonal wall, and their solid bodies push the carton off the exit side.
//
// Exits come from the `exits` table, one row per exit: [x from the infeed to the middle of its diagonal, side +1
// right / -1 left], any number of rows, numbered 1..N along travel. With exits on one side the shoes always come
// back to the other edge. With exits on both sides each shoe keeps the edge it was preset to. The preset switch is on
// the return, where a shoe comes round the tail sprocket under the end guard, and it sends the shoe to the right edge
// (ready to push left) or the left edge (ready to push right). The edge change happens out of sight, so on the deck a
// shoe moves sideways only at a divert. A switched shoe slides only if it sits on the edge opposite that exit, and it
// stays on the exit's side until its next preset.
//
// Two control modes. 'outputs': the PLC tracks the cartons and fires each exit's switch through a bit of the divert
// words, and presets the shoes with presetLeftTag. Its induction eye is on inductTag in both modes, the program's
// input for tracking. 'controller' (how real sorters run): the part is its own sorter
// controller. An induction eye across the deck latches the carton's destination from destTag, the part tracks the
// carton by its own slat travel, presets that carton's shoes and fires its exit's switch, and reports the sort.
//
// The carry is one hidden `conveys` deck. The slats are a posable array drawn only, so the deck is the one surface
// cargo rides on. The shoes are a second posable array with a box collider each, posed with the same index as their
// slat. Exits are openings in the side covers. The covers' curb is a posable array of short box colliders per side,
// since a rig link can't follow a table: step() stands each segment up along the cover, or parks it inside the deck
// slab (out of reach of cargo) where an exit opening is. The take-away conveyors are separate parts.
//
// This is the part's source. `npm run build-parts` writes behavior.ts (this script as the app ships it, with the
// _shared/ modules it imports joined in and `manifest` / `rig()` left out) and rig.json (the manifest, with the
// rig compiled from rig()).

// ---- from examples/parts/_shared/conveyorUnits.js ----
/** metres per second in one foot per minute */
const FPM_MS = 0.00508

/** `{ group }` to spread into a param, or nothing when there is no group */
const paramGroup = (group) => (group ? { group } : {})

/** Spread into the part's own m/s `speed` and `speedTag` params: shown only while the PLC speaks metres per second. */
const METRIC_ONLY = { visibleWhen: { param: 'fpmUnits', is: false } }

/** Params to stand BEFORE the part's own `speed`: the unit switch, and the speed in the other unit. */
function speedUnitParams(speedMs) {
  return {
    fpmUnits: { type: 'boolean', default: true, whenAbsent: false, imperialUnits: true, label: 'PLC speed in FPM', desc: 'The unit the PLC commands this conveyor in. On: feet per minute. Off: metres per second. The speed tag is a REAL either way, so switching changes what its value means and never how the program declares it. Set by the scene Units (Scene Properties), which switch every conveyor together, so the Inspector does not show it. A conveyor saved before this switch existed is in metres per second.' },
    speedFpm: { type: 'number', default: Math.round(speedMs / FPM_MS), min: -600, max: 600, step: 1, unit: 'FPM', label: 'Speed', visibleWhen: { param: 'fpmUnits', is: true }, desc: 'Surface speed in feet per minute. Negative runs it backwards. A program can command this through the FPM speed tag below.' },
  }
}

/** The param to stand right AFTER the part's own `speedTag`: the same setpoint, in FPM. */
function speedFpmTagParam(group) {
  return {
    speedFpmTag: { type: 'tag', dir: 'in', stType: 'REAL', setpointFor: 'speedFpm', default: '', label: 'Speed tag', ...paramGroup(group), visibleWhen: { param: 'fpmUnits', is: true }, desc: 'The program commands surface speed here in feet per minute, replacing the Speed field above, which then shows the live value read-only. Once BOUND this takes over even if no program writes it, so an unwritten tag holds the conveyor at 0.' },
  }
}

/** In step(): the Inspector readout of whichever speed field is in use. `v` is the effective m/s. */
function reportSpeed(ctx, fpm, v) {
  if (fpm) ctx.report('speedFpm', Math.round(v / FPM_MS)); else ctx.report('speed', v)
}

// ---- from examples/parts/_shared/conveyorDrive.js ----
/** Params to stand right AFTER the part's own `speed`: the drive's ramp, in seconds from stopped to rated. */
function driveRampParams(accelTime, decelTime) {
  return {
    accelTime: { type: 'number', unit: 's', default: accelTime, min: 0, max: 30, step: 0.1, label: 'Accel time', desc: 'How long the drive takes to bring the conveyor from stopped up to its rated speed (the speed that reads 30, under Comms > Feedback), like the acceleration time set on a VFD. A smaller change takes proportionally less. 0 starts instantly.' },
    decelTime: { type: 'number', unit: 's', default: decelTime, min: 0, max: 30, step: 0.1, label: 'Decel time', desc: 'How long the drive takes to bring the conveyor from rated speed down to a stop. Cargo keeps travelling while it does, so a box stopped at a photo-eye ends up past it. 0 stops instantly.' },
  }
}

/** Params to stand after the part's `runningTag`: the velocity feedback, the pulse and the encoder, in a
 *  `Feedback` section under `group`. */
function driveFeedbackParams(speedMs, group) {
  const fpm = Math.round(speedMs / FPM_MS)
  const g = paramGroup(group ? `${group}/Feedback` : 'Feedback')
  return {
    speedAt30: { type: 'number', default: speedMs, min: 0.01, max: 10, step: 0.01, label: 'Speed that reads 30 (m/s)', ...g, visibleWhen: { param: 'fpmUnits', is: false }, desc: 'The surface speed this conveyor reaches when its drive turns at 30. It scales the velocity tag: running at exactly this speed reads 30.' },
    speedAt30Fpm: { type: 'number', default: fpm, min: 1, max: 2000, step: 1, label: 'Speed that reads 30 (FPM)', ...g, visibleWhen: { param: 'fpmUnits', is: true }, desc: 'The surface speed, in feet per minute, this conveyor reaches when its drive turns at 30. It scales the velocity tag: running at exactly this speed reads 30.' },
    velocityTag: { type: 'tag', dir: 'out', stType: 'REAL', default: '', label: 'Velocity tag (30 at the speed above)', ...g, desc: 'Drive feedback the program reads: the effective speed as a share of the speed at 30 revolutions, times 30. Stopped reads 0, and a run tag holding the conveyor still counts as stopped.' },
    inchesPerPulse: { type: 'number', default: 1, min: 0.05, max: 100, step: 0.05, label: 'Travel per pulse (in)', ...g, desc: 'How far the surface travels between pulses on the pulse tag. A pulse cannot be finer than one simulation step, so a fast conveyor at a fine pitch needs a higher project simHz.' },
    pulseTag: { type: 'tag', dir: 'out', stType: 'BOOL', default: '', label: 'Pulse tag (one per pitch)', ...g, desc: 'An encoder for the program to count: TRUE for one simulation step each time the surface has travelled the inches above, in either direction, and FALSE otherwise.' },
    encoderTag: { type: 'tag', dir: 'out', stType: 'REAL', default: '', label: 'Encoder tag (travel)', unit: 'm', ...g, desc: 'Odometer of surface travel in metres, integrated on sim time: it climbs while the conveyor runs forward and counts back while it reverses. Latch it when a photo-eye sees a box, then act once it has advanced a known distance - the standard way to track product without a sensor at every station.' },
  }
}

/** What a conveyor remembers between steps for its ramp. Make one at the top level. */
function conveyorDrive() {
  return {
    driven: 0, // what the drive is actually doing (m/s): the command, through the accel/decel ramp
    rampStarted: false, // past the first step, from which every change of command ramps
  }
}

/** In step(): the unit the conveyor is set up in and the commanded speed, `{ fpm, setpointTag, commanded }`.
 *  `commanded` is always m/s, so everything after this call is m/s. */
function commandedSpeed(ctx) {
  const fpm = ctx.params.fpmUnits === true
  const setpointTag = fpm ? ctx.params.speedFpmTag : ctx.params.speedTag
  const unit = fpm ? FPM_MS : 1
  const commanded = (setpointTag ? ctx.readNumber(setpointTag) : fpm ? ctx.params.speedFpm : ctx.params.speed) * unit
  return { fpm, setpointTag, commanded }
}

/** In step(), after commandedSpeed(): the speed the surface actually runs at (m/s), `target` (the command, gates
 *  applied) through the drive's ramp. Away from 0 it accelerates at rated / accelTime; toward 0 it decelerates at
 *  rated / decelTime; a reversal runs down to 0 before it turns round.
 *  THE FIRST STEP: a conveyor whose speed or run gate a program owns starts from rest, because the program is
 *  starting the line; one running on its authored speed is already running at it, since nothing started it. */
function rampedSpeed(ctx, drive, cmd, target) {
  // rates are rated speed over the accel / decel time
  const rated = cmd.fpm ? ctx.params.speedAt30Fpm * FPM_MS : ctx.params.speedAt30
  let want = target
  if (!drive.rampStarted) {
    drive.rampStarted = true
    // no program commands this conveyor: its authored speed is a belt that is running, not one being started
    if (!(cmd.setpointTag || (ctx.params.runTag && ctx.tagDriven(ctx.params.runTag)))) drive.driven = want
  }
  if (want * drive.driven < 0) { if (ctx.params.decelTime > 0) want = 0; else drive.driven = 0 } // reversing: stop first
  const rampTime = Math.abs(want) > Math.abs(drive.driven) ? ctx.params.accelTime : ctx.params.decelTime
  drive.driven = rampTime > 0 && rated > 0 ? ctx.approach(drive.driven, want, (rated / rampTime) * ctx.dt) : want
  return drive.driven
}

/** In step(): the velocity feedback, the pulse and the encoder, from the effective speed `v` (m/s). */
function publishDrive(ctx, drive, cmd, v) {
  // the velocity as a share of the speed at 30
  const at30 = cmd.fpm ? ctx.params.speedAt30Fpm * FPM_MS : ctx.params.speedAt30
  if (ctx.params.velocityTag) ctx.writeNumber(ctx.params.velocityTag, at30 > 0 ? (v / at30) * 30 : 0)
  // the pulse and the encoder: the host counts the travel at this speed, on this step and on each one until the
  // next call, so nothing here keeps the conveyor awake to count
  if (ctx.params.pulseTag || ctx.params.encoderTag) {
    const inches = ctx.params.inchesPerPulse > 0 ? ctx.params.inchesPerPulse : 1
    ctx.countTravel({ speed: v, encoderTag: ctx.params.encoderTag, pulseTag: ctx.params.pulseTag, pulseEvery: inches * 0.0254 })
  }
}

/** In react(), last: ask for the next tick while the drive ramps toward `target` (the command, gates applied, as
 *  handed to rampedSpeed). A conveyor at its commanded speed waits for a tag to change: its surface keeps the speed
 *  it was last given, and the host goes on counting its pulse and its encoder (publishDrive). */

// ---- from examples/parts/_shared/conveyorFriction.js ----
/** The `friction` param, with the surface's default grip against a carton. */
function frictionParam(carton) {
  return {
    friction: { type: 'number', default: carton, min: 0, step: 0.01, label: 'Friction', desc: 'Grip between the running surface and a standard carton, the figure a belt datasheet quotes. A smooth PVC belt is about 0.4, a rough-top incline belt about 0.9 and a low-friction plastic modular belt about 0.2, made for product to slide while it accumulates. Bare steel rollers are about 0.4. Other cargo grips by its own friction against the same surface.' },
  }
}

const SLAT_W = 0.14 //     slat size along travel
const SLAT_T = 0.025 //    slat depth below the deck top
const SLAT_OVER = 0.02 //  how far a slat runs past the usable width each side, under the covers
const SPROCKET_R = 0.07 // the chain's turn radius at each end, measured to the slat top
const END_INSET = 0.06 //  room between the sprocket's turn and the part's end, for the end guard
const SHOE = [0.1, 0.035, 0.09] // shoe collider and drawn block: along travel, height, across
const SHOE_CLEAR = 0.01 // gap between a shoe at its edge and the cover
const CH = 0.28 //         side channel depth below the deck
const COVER_H = 0.035 //   cover top above the deck
const COVER_W = 0.05 //    cover width, from the deck edge outward
const OPEN_BEFORE = 0.95 // an exit opening starts this far before the end of the shoes' diagonal, where cartons go over
const OPEN_AFTER = 0.1 //   and ends this far past it
const MAX_EXITS = 128 //   four 32-bit divert words
const EXIT_MIN_GAP = 0.3 // a row closer than this to the exit before it (along travel) is left out
const DEFAULT_EXITS = [[2, 1], [4, 1], [6, 1]]
const CURB_SEG = 0.2 //    nominal length of one curb collider segment
const EYE_X = 0.3 //       the induction eye, this far after the infeed end
const TRACK_M = 0.08 //    a carton's shoes reach this far past its front and back (about half a slat pitch)
const GB_Z = [-0.09, 0.09] // the gear motor's sides along its output bore, from the bore centre (a thin cable on −Z goes past)
const GB_CLEAR = 0.05 //    gap from the channel web to the gear motor's inner side, past the leg bracket

const drive = conveyorDrive() // the ramp, the pulse and the encoder, remembered between steps
// Per-shoe state. edge[i] is the edge shoe i rests at (+1 right, −1 left). exit[i] is 0 while it rests there, else
// the exit number it is sliding across for. lastU[i] is its place round the loop last step, to see it cross a switch
// point or wrap. q[i] is its place in deck travel (see the controller below), cid[i] the carton it was preset for (0:
// none). Refilled when the count, the exits or the control mode change.
// The controller: s is the slat travel so far (the part's own encoder), cartons the cartons it tracks, eye the
// induction eye last step, sorted the last exit it sorted to.
const shoes = { n: -1, key: '', edge: [], exit: [], lastU: [], q: [], cid: [], phase: 0, s: 0, cartons: [], nextId: 1, eye: false, sorted: 0 }

const num = (v, d) => (typeof v === 'number' && isFinite(v) ? v : d)

// Everything the look and the behavior share, from the params.
function layout(p) {
  var L = Math.max(num(p.length, 8), 1)
  var W = Math.max(num(p.width, 1), 0.3)
  var xc = L / 2 - SPROCKET_R - END_INSET // sprocket centres at ±xc
  var run = 2 * xc // top run between the sprocket centres
  var arc = (Math.PI * SPROCKET_R) / 2 // a quarter turn: the slats go out of sight below the end guard
  var zEdge = W / 2 - SHOE[2] / 2 - SHOE_CLEAR // a shoe's centre at either edge, as |z|
  var angle = (Math.min(Math.max(num(p.divertAngle, 20), 5), 60) * Math.PI) / 180
  var span = (2 * zEdge) / Math.tan(angle) // travel along X while a shoe crosses the deck
  // The exits table: rows [x from the infeed end to the middle of the shoes' diagonal, side]. Sorted along travel and
  // numbered 1..N in that order. A row's x is clamped so its whole diagonal is on the top run, and a row that lands
  // within EXIT_MIN_GAP of the exit before it is left out (its number stays unused).
  var rows = []
  var src = Array.isArray(p.exits) ? p.exits : DEFAULT_EXITS
  for (var r = 0; r < src.length; r++) {
    var row = src[r]
    if (!Array.isArray(row) || typeof row[0] !== 'number' || !isFinite(row[0])) continue
    rows.push({ d: row[0], side: num(row[1], 1) < 0 ? -1 : 1, r: r })
  }
  rows.sort(function (a, b) { return a.d - b.d || a.r - b.r })
  if (rows.length > MAX_EXITS) rows.length = MAX_EXITS
  var xMin = -xc + span / 2, xMax = xc - span / 2
  var exits = []
  var last = -Infinity
  var cnt = Math.max(1, Math.round(L / CURB_SEG)), seg = L / cnt // the curb segments, as the host counts them
  var reach = { '1': -L / 2, '-1': -L / 2 } // how far each side's cover is already cut
  for (var k = 0; k < rows.length && xMin <= xMax; k++) {
    var at = Math.min(Math.max(-L / 2 + rows[k].d, xMin), xMax)
    if (at - last < EXIT_MIN_GAP) continue
    last = at
    var e = { n: k + 1, at: at, sw: at - span / 2, end: at + span / 2, side: rows[k].side, o0: 0, o1: 0, open: false }
    // its opening in that side's cover, over the last stretch of the diagonal where cartons go over the edge, snapped
    // out to whole curb segments so the drawn gap and the colliders' gap are the same
    var o0 = Math.max(e.end - OPEN_BEFORE, reach[e.side]), o1 = Math.min(e.end + OPEN_AFTER, L / 2)
    o0 = -L / 2 + Math.floor((o0 + L / 2) / seg + 1e-6) * seg
    o1 = Math.min(-L / 2 + Math.ceil((o1 + L / 2) / seg - 1e-6) * seg, L / 2)
    if (o1 - o0 >= 0.1) {
      e.o0 = o0
      e.o1 = o1
      e.open = true
      reach[e.side] = o1
    }
    exits.push(e)
  }
  var hasR = false, hasL = false
  for (var j = 0; j < exits.length; j++) if (exits[j].side > 0) hasR = true; else hasL = true
  var both = hasR && hasL
  // one-sided: the shoes' home edge, opposite the exits (left with no exits)
  var home = exits.length ? -exits[0].side : -1
  // the gear motor's side: opposite the first exit
  var motor = home
  return {
    L: L, W: W, xc: xc, run: run, arc: arc, loop: run + 2 * arc, both: both, home: home, zEdge: zEdge, span: span, exits: exits, motor: motor, driveZ: driveZ(W, motor),
    // where a shoe coming round the tail joins the deck's travel: it wraps level with the tail shaft and gains only
    // SPROCKET_R along the deck while it travels the quarter turn, so it lands under the deck point that was here
    xPre: -xc - arc, xEye: -L / 2 + EYE_X,
  }
}

// The gearbox's bore centre along Z for the motor side ms: its inner side GB_CLEAR outside the channel web
function driveZ(W, ms) {
  var web = W / 2 + 0.035
  return ms < 0 ? -(web + GB_CLEAR) - GB_Z[1] : web + GB_CLEAR - GB_Z[0]
}

// A place round the loop (0 at the tail's quarter turn) as the slat's top centre and its turn about Z. The return run
// is not drawn: past the head's quarter turn a slat wraps to u = 0, level with the tail shaft at x = -xc - SPROCKET_R,
// which is END_INSET after the infeed end. The wrap is a jump the length of the machine in one step, and a posable copy
// pushes what it touches at that speed, so it is made where no cargo can be: at both ends the shoe stands upright
// under its end guard, inside the part's length, from 0.02 m to 0.12 m below the deck top.
function slatAt(lay, u) {
  var r = SPROCKET_R
  if (u < lay.arc) {
    var tt = -Math.PI / 2 + u / r // rising round the tail sprocket
    return { x: -lay.xc + r * Math.sin(tt), y: -r + r * Math.cos(tt), t: tt }
  }
  if (u < lay.arc + lay.run) return { x: -lay.xc + (u - lay.arc), y: 0, t: 0 }
  var th = (u - lay.arc - lay.run) / r // diving round the head sprocket
  return { x: lay.xc + r * Math.sin(th), y: -r + r * Math.cos(th), t: th }
}

definePart({
  params: {
    length: { type: 'number', default: 8, min: 4, max: 30, step: 0.1, label: 'Length (m)', handle: { kind: 'face', axis: 'x' }, group: 'Size', desc: 'Sorter length along travel, infeed to discharge. Drag the dot on either end face to resize in the viewport.' },
    width: { type: 'number', default: 1, min: 0.5, max: 1.6, step: 0.05, label: 'Width (m)', handle: { kind: 'face', axis: 'z' }, group: 'Size', desc: 'Usable deck width between the side covers. The shoes travel across all of it, so a wider deck needs a longer diagonal at the same divert angle.' },
    exits: { type: 'numberList', arity: 2, columns: ['x m', 'side ±1'], default: DEFAULT_EXITS, label: 'Exits', group: 'Exits', desc: 'One row per exit: its distance from the infeed end to the middle of the shoes\' diagonal, and its side looking along travel (+1 right, -1 left). Exits are numbered 1, 2, 3... in order along travel, whatever the row order. A row is moved in so its diagonal fits on the deck, and left out if it then lands within 0.3 m of the exit before it. With exits on both sides the shoes are preset to an edge for each carton before they come up onto the deck. Up to 128 exits.' },
    divertAngle: { type: 'number', unit: '°', default: 20, min: 10, max: 45, step: 1, label: 'Divert angle', group: 'Exits', desc: 'Angle of the shoes\' diagonal to the direction of travel. A steeper angle diverts in a shorter length but pushes the carton harder sideways.' },
    control: {
      type: 'enum', default: 'controller', label: 'Control', group: 'Exits',
      desc: 'Who tracks the cartons. Sorter controller: the sorter does, as real sorters run. Its induction eye 0.3 m after the infeed latches each carton\'s destination from the Destination tag, and it presets the shoes and fires the exit on its own. PLC outputs: the program tracks every carton and fires each exit\'s switch through the divert words, and presets the shoes with the Preset left tag.',
      options: [
        { value: 'controller', label: 'Sorter controller' },
        { value: 'outputs', label: 'PLC outputs' },
      ],
    },
    showEye: { type: 'boolean', default: true, label: 'Show induction eye beam', group: 'Exits', desc: 'Draw the induction eye\'s beam across the deck. A viewing aid only.' },
    ...speedUnitParams(2),
    speed: { type: 'number', unit: 'm/s', ...METRIC_ONLY, default: 2, min: -3, max: 3, step: 0.1, label: 'Speed', desc: 'Slat speed along travel. Shoes divert only while the sorter runs forward.' },
    ...driveRampParams(1, 1),
    ...frictionParam(0.5),
    standHeight: { type: 'number', default: 0.8, min: 0.3, max: 3, step: 0.01, rest: 'surfaceBelow', label: 'Stand height (m)', desc: 'Height of the deck above whatever is beneath it, which sets the leg length. The host fills this in when you drop or snap the sorter.' },
    speedTag: { type: 'tag', ...METRIC_ONLY, dir: 'in', stType: 'REAL', setpointFor: 'speed', default: '', label: 'Speed tag', group: 'Comms', desc: 'The program commands slat speed here, replacing the Speed field above. Once BOUND it takes over even if no program drives it, and an undriven tag reads 0.' },
    ...speedFpmTagParam('Comms'),
    runTag: { type: 'tag', dir: 'in', stType: 'BOOL', onlyWhenDriven: true, default: '', label: 'Run tag (runs while true)', group: 'Comms', desc: 'Start/stop gate: false forces the speed to 0. It only takes effect once a program DRIVES it, so binding it alone does not stop the sorter.' },
    runningTag: { type: 'tag', dir: 'out', stType: 'BOOL', default: '', label: 'Running tag (true while moving)', group: 'Comms', desc: 'True whenever the slats are actually moving, gates included.' },
    // ---- control mode 'outputs': the PLC tracks and fires the switches
    presetLeftTag: { type: 'tag', dir: 'in', stType: 'BOOL', default: '', label: 'Preset left tag (true = next carton goes left)', group: 'Comms', visibleWhen: { param: 'control', is: 'outputs' }, desc: 'Exits on both sides only. The preset switch is on the return, under the end guard. It reads this tag while the box\'s shoes come round the infeed end, level with the tail shaft 0.06 m after the infeed end, and puts each shoe on the right edge while the tag is TRUE, ready to push the carton to a left exit, else on the left edge, ready to push it to a right exit. The shoe changes edge out of sight, so on the deck it moves sideways only at a divert. The shoes that end up under a carton come round while the carton itself crosses a point about 0.02 m after the infeed end (a shoe rising round the tail sprocket travels 0.11 m but gains only 0.07 m along the deck), so the program holds this tag while the carton spans that point.' },
    divertWord1Tag: { type: 'tag', dir: 'in', stType: 'DINT', default: '', label: 'Divert word 1 tag (exits 1-32)', group: 'Comms', visibleWhen: { param: 'control', is: 'outputs' }, desc: 'One bit per exit: bit 0 fires exit 1, bit 31 exit 32. While an exit\'s bit is set, every shoe that passes its switch point (the start of its diagonal) is switched and sweeps across the deck, if it waits on the edge opposite that exit. The program sets the bit from just before the carton\'s front reaches the switch point until its back is past it.' },
    divertWord2Tag: { type: 'tag', dir: 'in', stType: 'DINT', default: '', label: 'Divert word 2 tag (exits 33-64)', group: 'Comms', visibleWhen: { param: 'control', is: 'outputs' }, desc: 'Bit 0 fires exit 33, bit 31 exit 64, as for word 1.' },
    divertWord3Tag: { type: 'tag', dir: 'in', stType: 'DINT', default: '', label: 'Divert word 3 tag (exits 65-96)', group: 'Comms', visibleWhen: { param: 'control', is: 'outputs' }, desc: 'Bit 0 fires exit 65, bit 31 exit 96, as for word 1.' },
    divertWord4Tag: { type: 'tag', dir: 'in', stType: 'DINT', default: '', label: 'Divert word 4 tag (exits 97-128)', group: 'Comms', visibleWhen: { param: 'control', is: 'outputs' }, desc: 'Bit 0 fires exit 97, bit 31 exit 128, as for word 1.' },
    // ---- control mode 'controller': the sorter tracks and fires its own switches
    destTag: { type: 'tag', dir: 'in', stType: 'INT', default: '', label: 'Destination tag (exit number for the next carton)', group: 'Comms', visibleWhen: { param: 'control', is: 'controller' }, desc: 'The exit the next carton goes to, 1 to the number of exits; 0 or any other value sends it on to the discharge end. Latched when the carton\'s front reaches the induction eye. Set it before the carton reaches the infeed end and hold it until the Induction tag turns on: with exits on both sides the shoes under the carton\'s front are preset from it as they come round, before the eye sees the carton. A carton whose shoes were preset to the wrong edge is not diverted and runs to the end.' },
    inductTag: { type: 'tag', dir: 'out', stType: 'BOOL', default: '', label: 'Induction tag (true = eye blocked)', group: 'Comms', desc: 'The induction eye: true while a carton is in its beam, 0.3 m after the infeed end. In both control modes: with PLC outputs the program tracks each carton from it.' },
    sortedExitTag: { type: 'tag', dir: 'out', stType: 'INT', default: '', label: 'Sorted exit tag (last exit sorted to)', group: 'Comms', visibleWhen: { param: 'control', is: 'controller' }, desc: 'The exit the last diverted carton went to, written when its back passes that exit\'s switch point, and held until the next sort. 0 until the first.' },
    sortPulseTag: { type: 'tag', dir: 'out', stType: 'BOOL', default: '', label: 'Sort pulse tag (one scan per sort)', group: 'Comms', visibleWhen: { param: 'control', is: 'controller' }, desc: 'True for one step each time a carton is diverted, the step the Sorted exit tag is written.' },
    noSortTag: { type: 'tag', dir: 'out', stType: 'BOOL', default: '', label: 'No sort tag (one scan per carton run to the end)', group: 'Comms', visibleWhen: { param: 'control', is: 'controller' }, desc: 'True for one step when a carton that was not diverted passes the last exit: no destination, an exit that does not exist, or shoes preset too late.' },
    ...driveFeedbackParams(2, 'Comms'),
  },
  geometry(g, p) {
    var lay = layout(p)
    var L = lay.L, hw = lay.W / 2
    var parts = []
    // A section for extrude(): counter-clockwise, as the builder wants it. The far side's sections are built by
    // mirroring z, which turns the winding round, so every section goes through here.
    var ccw = function (poly) {
      var a = 0
      for (var i = 0; i < poly.length; i++) {
        var q = poly[(i + 1) % poly.length]
        a += poly[i][0] * q[1] - q[0] * poly[i][1]
      }
      return a < 0 ? poly.slice().reverse() : poly
    }
    // a (y, z) section drawn for the +Z side, put on side s (±1)
    var onSide = function (sec, s) {
      return ccw(sec.map(function (q) { return [q[0], s * q[1]] }))
    }
    // a rounded corner's points, from angle a0 to a1 round (cy, cz) at radius r, as (y, z)
    var corner = function (out, cy, cz, r, a0, a1) {
      for (var i = 0; i <= 4; i++) {
        var a = a0 + ((a1 - a0) * i) / 4
        out.push([cy + r * Math.sin(a), cz + r * Math.cos(a)])
      }
    }

    // ---- one slat: an extruded aluminium section across the deck, with a hollow core and a stiffening web
    var sw = SLAT_W / 2
    var section = [[-sw, -0.008], [-0.05, -0.008], [-0.05, -SLAT_T], [0.05, -SLAT_T], [0.05, -0.008], [sw, -0.008], [sw, 0], [-sw, 0]]
    var core = [[-0.04, -0.021], [0.04, -0.021], [0.04, -0.011], [-0.04, -0.011]]
    var slat = g.extrude(section, -(hw + SLAT_OVER), hw + SLAT_OVER, { holes: [core], bevel: 0.002 })
    parts.push({ desc: slat, material: 'slat', link: 'slat' })

    // ---- one shoe: a moulded polymer block, its faces sloped toward the carton on both sides and its top edges
    // rounded. Drawn as the collider's block, origin at its centre.
    var sx = SHOE[0] / 2, sy = SHOE[1] / 2, sz = SHOE[2] / 2
    var topZ = sz - 0.016, rr = 0.01
    var shoeSec = [[-sy, -sz], [-sy, sz]]
    corner(shoeSec, sy - rr, topZ - rr, rr, Math.PI / 2 - 0.35, 0) // the +Z push face rounding into the top
    corner(shoeSec, sy - rr, -topZ + rr, rr, 0, -Math.PI / 2 + 0.35) // the top rounding into the −Z push face
    var shoe = g.extrude(ccw(shoeSec), -sx, sx, { axis: 'x', bevel: 0.006 })
    parts.push({ desc: shoe, material: 'shoe', link: 'shoe' })

    var steel = []
    var ow = hw + 0.035 // the side channels' outer face, where the leg uprights stand
    // ---- side channels, full length: a deep formed C, web outside, the bottom flange turned up in a stiffening
    // return, and an upper flange under the slat ends that carries their wear strip
    var chan = [[-0.012, ow], [-CH, ow], [-CH, hw - 0.03], [-CH + 0.028, hw - 0.03], [-CH + 0.028, hw - 0.024], [-CH + 0.005, hw - 0.024],
      [-CH + 0.005, ow - 0.005], [-0.036, ow - 0.005], [-0.036, hw - 0.004], [-0.03, hw - 0.004], [-0.03, ow - 0.005], [-0.012, ow - 0.005]]
    // a pressed stiffening bead along each web, half-way down
    var bead = [[-0.12, ow], [-0.12, ow + 0.004], [-0.14, ow + 0.004], [-0.14, ow]]
    for (var s = -1; s <= 1; s += 2) {
      steel.push(g.extrude(onSide(chan, s), -L / 2, L / 2, { axis: 'x' }))
      steel.push(g.extrude(onSide(bead, s), -L / 2 + 0.03, L / 2 - 0.03, { axis: 'x', bevel: 0.0015 }))
    }
    // ---- covers over the slat ends: a solid guide bar at the deck edge under a sheet top whose lip turns down
    // outside the channel web, broken at each of that side's exit openings.
    var coverSec = [[0.002, hw + 0.001], [0.002, hw + 0.012], [COVER_H - 0.004, hw + 0.012], [COVER_H - 0.004, ow + 0.001], [-0.05, ow + 0.001],
      [-0.05, ow + 0.006], [COVER_H, ow + 0.006], [COVER_H, hw + 0.009], [COVER_H - 0.008, hw + 0.001]]
    var cover = function (side, x0, x1) {
      if (x1 - x0 < 0.02) return
      steel.push(g.extrude(onSide(coverSec, side), x0, x1, { axis: 'x', bevel: 0.002 }))
    }
    // ---- exits: an opening in that side's cover over the last stretch of the shoes' diagonal, where the carton
    // goes over the edge, and a transfer plate sloping down and out from it. Drawn only: the curb segments there are
    // parked by step(), so nothing there has a body. layout() works out the openings, snapped to whole curb segments.
    var plates = []
    var plateSec = [[-0.003, hw + 0.022], [-0.015, hw + 0.022], [-0.04, ow + 0.24], [-0.06, ow + 0.245], [-0.06, ow + 0.25], [-0.034, ow + 0.25]]
    var gusset = [[-0.012, ow], [-0.1, ow], [-0.032, ow + 0.2]]
    for (var cs = -1; cs <= 1; cs += 2) {
      var x = -L / 2
      for (var k = 0; k < lay.exits.length; k++) {
        var e = lay.exits[k]
        if (e.side !== cs || !e.open) continue
        var o0 = e.o0, o1 = e.o1
        cover(cs, x, o0)
        x = o1
        plates.push(g.extrude(onSide(plateSec, cs), o0 + 0.01, o1 - 0.01, { axis: 'x', bevel: 0.002 }))
        for (var gi = 0; gi < 2; gi++) {
          var px = gi ? o1 - 0.06 : o0 + 0.06
          plates.push(g.extrude(onSide(gusset, cs), px - 0.003, px + 0.003, { axis: 'x' }))
        }
        // the cover's cut ends, each closed by a post down the web
        steel.push(g.bevelBox([0.012, COVER_H + 0.05, 0.03], [o0 - 0.006, (COVER_H - 0.05) / 2, cs * (ow - 0.01)], 0.002))
        steel.push(g.bevelBox([0.012, COVER_H + 0.05, 0.03], [o1 + 0.006, (COVER_H - 0.05) / 2, cs * (ow - 0.01)], 0.002))
      }
      cover(cs, x, L / 2)
    }
    if (plates.length) parts.push({ desc: g.merge.apply(g, plates), material: 'plate' })
    // ---- the induction eye ('controller' mode): the eye's housing on the left cover, its reflector on the right.
    // Drawn only, like any photo-eye.
    if (p.control !== 'outputs') {
      parts.push({ desc: g.bevelBox([0.04, 0.07, 0.035], [lay.xEye, COVER_H + 0.035, -(hw + 0.03)], 0.004), material: 'drive' })
      parts.push({ desc: g.bevelBox([0.04, 0.05, 0.008], [lay.xEye, COVER_H + 0.025, hw + 0.016], 0.002), material: 'shoe' })
    }

    // ---- return pan under the top run: hides the empty space where the slats come back
    steel.push(g.box([2 * lay.xc, 0.004, 2 * (ow - 0.005)], [0, -2 * SPROCKET_R - 0.03, 0]))
    // ---- cross members under the frame at each leg station (the host's leg grid) and half-way between them
    var stations = [0.15]
    for (var st = Math.ceil(1.15 / 3.05) * 3.05; st <= L - 1.15 + 1e-6; st += 3.05) stations.push(st)
    stations.push(L - 0.15)
    var ties = []
    for (var si = 0; si < stations.length; si++) {
      ties.push(stations[si])
      if (si + 1 < stations.length && stations[si + 1] - stations[si] > 1.2) ties.push((stations[si] + stations[si + 1]) / 2)
    }
    for (var ti = 0; ti < ties.length; ti++) {
      steel.push(g.bevelBox([0.06, 0.05, 2 * (ow - 0.005)], [-L / 2 + ties[ti], -CH + 0.03, 0], 0.004, ['z-', 'z+']))
    }

    // ---- end housings: a guard round each sprocket's lower half where the slats go out of sight, an end plate down
    // to the channel bottom, a dead plate the cargo crosses with a rolled nose, the sprocket shaft and its bearings
    var R0 = SPROCKET_R + 0.045, R1 = SPROCKET_R + 0.05
    var hard = []
    for (var end = -1; end <= 1; end += 2) {
      var cx = end * lay.xc, cy = -SPROCKET_R
      var band = []
      for (var a = 0; a <= 12; a++) {
        var th = (Math.PI / 6) + ((5 * Math.PI) / 6) * (a / 12) // 30° to 180°, θ as slatAt measures it
        band.push([cx + end * R1 * Math.sin(th), cy + R1 * Math.cos(th)])
      }
      for (var b = 12; b >= 0; b--) {
        var tb = (Math.PI / 6) + ((5 * Math.PI) / 6) * (b / 12)
        band.push([cx + end * R0 * Math.sin(tb), cy + R0 * Math.cos(tb)])
      }
      if (end < 0) band.reverse()
      steel.push(g.extrude(band, -(ow - 0.005), ow - 0.005))
      // end plate, flush with the channels' ends
      steel.push(g.bevelBox([0.006, CH - 0.012, 2 * ow], [end * (L / 2 - 0.003), -(CH + 0.012) / 2, 0], 0.002))
      // dead plate between the slats' dive and the part's end, with a rolled nose over the end plate
      var dx0 = cx + end * 0.045, dx1 = end * (L / 2 - 0.006)
      steel.push(g.box([Math.abs(dx1 - dx0), 0.006, 2 * hw], [(dx0 + dx1) / 2, -0.003, 0]))
      steel.push(g.cylinder(0.008, 2 * hw, [end * (L / 2 - 0.006), -0.008, 0], { axis: 'z', segments: 12 }))
      parts.push({ desc: g.cylinder(0.025, 2 * ow + 0.08, [cx, cy, 0], { axis: 'z', segments: 16 }), finish: 'roller' })
      // a flange bearing on each web; the idler's (tail) carry take-up screws
      for (var bs = -1; bs <= 1; bs += 2) {
        if (end > 0 && bs === lay.motor) continue // the gear motor sits there
        hard.push(g.bevelBox([0.11, 0.11, 0.016], [cx, cy, bs * (ow + 0.008)], 0.006, [bs > 0 ? 'z-' : 'z+']))
        hard.push(g.cylinder(0.035, 0.03, [cx, cy, bs * (ow + 0.025)], { axis: 'z', segments: 16 }))
        if (end < 0) {
          hard.push(g.bevelBox([0.05, 0.03, 0.02], [cx - 0.1, cy, bs * (ow + 0.01)], 0.004, [bs > 0 ? 'z-' : 'z+']))
          hard.push(g.cylinder(0.008, 0.16, [cx - 0.04, cy, bs * (ow + 0.012)], { axis: 'x', segments: 8 }))
        }
      }
    }
    parts.push({ desc: g.merge.apply(g, steel), material: 'channel' })

    // ---- the head shaft's stub on the motor side, from the channel web into the gearbox's hollow output (the
    // gear motor is the FabKit model on the 'drive' link)
    var ms = lay.motor
    var stubIn = ow + 0.04, stubOut = Math.abs(lay.driveZ)
    parts.push({ desc: g.cylinder(0.025, stubOut - stubIn, [lay.xc, -SPROCKET_R, ms * (stubIn + stubOut) / 2], { axis: 'z', segments: 16 }), finish: 'roller' })
    // a torque arm: a flat bar from the channel web under the gearbox's feet, which holds the housing from turning
    var armIn = ow, armOut = stubOut - 0.02, armY = -SPROCKET_R - 0.1035 - 0.005 // the housing's underside, 0.1035 below the bore
    hard.push(g.bevelBox([0.05, 0.01, armOut - armIn], [lay.xc + 0.04, armY, ms * (armIn + armOut) / 2], 0.002))
    parts.push({ desc: g.merge.apply(g, hard), material: 'drive' })
    return parts
  },
  step(ctx) {
    // Tag precedence as on every conveyor: the speed tag replaces the speed param, the run tag gates it to 0 while a
    // program drives it, and the running tag reports the effective speed.
    const cmd = commandedSpeed(ctx)
    const running = ctx.tagDriven(ctx.params.runTag) ? ctx.readTag(ctx.params.runTag) : true
    const speed = rampedSpeed(ctx, drive, cmd, running ? cmd.commanded : 0)
    reportSpeed(ctx, cmd.fpm, speed)
    if (ctx.params.runningTag) ctx.writeTag(ctx.params.runningTag, speed !== 0)
    publishDrive(ctx, drive, cmd, speed)
    ctx.setSurfaceSpeed(speed)

    const lay = layout(ctx.params)
    // the drive sits on the head shaft, on the motor side: its joint slides it across from its rest on the left
    ctx.setJoint('driveSide', lay.driveZ - driveZ(lay.W, -1))
    poseCurbs(ctx, lay)
    const ctl = ctx.params.control !== 'outputs'
    const n = Math.min(ctx.arrayCount('slat'), ctx.arrayCount('shoe'))
    if (n <= 0) return
    let key = n + (ctl ? 'c' : 'o')
    for (let k = 0; k < lay.exits.length; k++) key += '|' + lay.exits[k].n + ':' + lay.exits[k].side + ':' + lay.exits[k].sw.toFixed(4)
    if (shoes.n !== n || shoes.key !== key) {
      shoes.n = n
      shoes.key = key
      // every shoe starts at the home edge, or with exits on both sides on the edge ready for the first exit
      shoes.edge = new Array(n).fill(lay.home)
      shoes.exit = new Array(n).fill(0)
      shoes.lastU = new Array(n).fill(-1)
      shoes.q = new Array(n).fill(0)
      // each shoe's place in travel, q = s - x (see below), so the eye can check the shoes already on the deck
      for (let i = 0; i < n; i++) shoes.q[i] = shoes.s - (lay.xPre + ((shoes.phase + (i * lay.loop) / n) % lay.loop))
      shoes.cid = new Array(n).fill(0)
      shoes.cartons = []
      shoes.eye = false
      shoes.sorted = 0
    }
    const exitOf = (no) => {
      for (let k = 0; k < lay.exits.length; k++) if (lay.exits[k].n === no) return lay.exits[k]
      return null
    }
    const cartonOf = (id) => {
      for (let c = 0; c < shoes.cartons.length; c++) if (shoes.cartons[c].id === id) return shoes.cartons[c]
      return null
    }
    // The slat travel so far: the controller's encoder. A point of the deck keeps one place in travel, q = s - x, as
    // it rides along, so a carton or a shoe is tracked by its q and found again at x = s - q.
    shoes.s += speed * ctx.dt
    const s = shoes.s

    // ---- 'outputs': the PLC fires each exit's switch with its bit of the divert words, and with exits on both
    // sides the preset switch sends a shoe coming round the tail to the right edge while presetLeftTag is TRUE, else
    // the left
    let divert = null
    let presetEdge = lay.home
    // ---- 'controller': the exit the PLC presents for the next carton, read live
    let destLive = null
    if (!ctl) {
      const words = [
        ctx.params.divertWord1Tag ? ctx.readNumber(ctx.params.divertWord1Tag) : 0,
        ctx.params.divertWord2Tag ? ctx.readNumber(ctx.params.divertWord2Tag) : 0,
        ctx.params.divertWord3Tag ? ctx.readNumber(ctx.params.divertWord3Tag) : 0,
        ctx.params.divertWord4Tag ? ctx.readNumber(ctx.params.divertWord4Tag) : 0,
      ]
      divert = []
      for (let k = 0; k < lay.exits.length; k++) {
        const b = lay.exits[k].n - 1 // bit b % 32 of word b / 32
        divert.push((((num(words[b >> 5], 0) | 0) >>> (b & 31)) & 1) === 1)
      }
      if (lay.both) presetEdge = ctx.params.presetLeftTag && ctx.readTag(ctx.params.presetLeftTag) === true ? 1 : -1
    } else {
      // THE CONTROLLER'S TIMING. A shoe's edge is set as it comes round the tail (the preset switch), and it lands
      // under the deck point that was then at lay.xPre (0.02 m after the infeed end). The induction eye is at
      // lay.xEye (0.3 m), so by the time the eye sees a carton's front, the shoes under its first 0.28 m have already
      // come round. Those shoes are preset from destTag as the PLC presents it for the next carton: the PLC sets
      // destTag before the carton reaches the infeed end (as a sorter's destination comes from a scanner or the WMS
      // upstream). On the eye's leading edge the part latches destTag as the carton's destination and checks those
      // shoes: if any sits on the wrong edge (destTag came late), the carton is not sortable and runs to the end, a
      // late-destination no sort, as on a real sorter. From then on every shoe coming round under the carton (its
      // front to its back, TRACK_M either side) is preset for its exit and belongs to it; the back is known when the
      // eye clears. Shoes coming round between cartons follow destTag again. So two cartons for opposite sides need a
      // gap of about 0.3 m (the eye's distance from the preset point): the shoes behind a carton are preset for it
      // until the eye clears.
      // An exit's switch fires for a shoe that belongs to a carton bound for that exit, so it fires while the carton
      // spans the switch point (TRACK_M either side). The sort is reported when the carton's back has passed the
      // switch point; a carton not sorted is reported when its back passes the last exit's switch point.
      destLive = exitOf(ctx.params.destTag ? Math.round(num(ctx.readNumber(ctx.params.destTag), 0)) : 0)
      const eye = ctx.sense('eye').hit === true
      if (eye && !shoes.eye) {
        // a carton's front at the eye: latch its destination
        const c = { id: shoes.nextId++, dest: destLive ? destLive.n : 0, qf: s - lay.xEye, qr: null, ok: !!destLive }
        if (c.ok) {
          const want = -destLive.side
          const qWrap = s - lay.xPre // shoes at q up to this have come round
          for (let i = 0; i < n; i++) {
            const q = shoes.q[i]
            if (q >= c.qf && q <= qWrap && (shoes.edge[i] !== want || shoes.exit[i] > 0)) c.ok = false
          }
          if (c.ok) {
            for (let i = 0; i < n; i++) {
              const q = shoes.q[i]
              if (q < c.qf - TRACK_M || q > qWrap || shoes.edge[i] !== want) continue
              if (q >= c.qf || !cartonOf(shoes.cid[i])) shoes.cid[i] = c.id
            }
          }
        }
        shoes.cartons.push(c)
      } else if (!eye && shoes.eye) {
        // its back has cleared the eye: shoes preset behind it no longer belong to it
        for (let c = shoes.cartons.length - 1; c >= 0; c--) {
          const ct = shoes.cartons[c]
          if (ct.qr !== null) continue
          ct.qr = s - lay.xEye
          for (let i = 0; i < n; i++) if (shoes.cid[i] === ct.id && shoes.q[i] > ct.qr + TRACK_M) shoes.cid[i] = 0
          break
        }
      }
      shoes.eye = eye
    }
    // the sortable carton a shoe coming round at q goes under: inside its length first, else within TRACK_M of it
    const cartonAt = (q) => {
      for (let pass = 0; pass < 2; pass++) {
        const m = pass ? TRACK_M : 0
        for (let c = 0; c < shoes.cartons.length; c++) {
          const ct = shoes.cartons[c]
          if (!ct.ok) continue
          if (q >= ct.qf - m && q <= (ct.qr === null ? Infinity : ct.qr + m)) return ct
        }
      }
      return null
    }

    // The slats are spread evenly round the loop, so the gap stays even whatever count the host built.
    const gap = lay.loop / n
    shoes.phase = (((shoes.phase + speed * ctx.dt) % lay.loop) + lay.loop) % lay.loop
    const half = SHOE[1] / 2
    for (let i = 0; i < n; i++) {
      const u = (shoes.phase + i * gap) % lay.loop
      const at = slatAt(lay, u)
      ctx.setSubPose('slat', { position: [at.x, at.y, 0], rotation: [0, 0, -at.t] }, i)

      const lastU = shoes.lastU[i]
      if (lastU < 0) {
        shoes.q[i] = s - (lay.xPre + u) // first sight: its place in travel
      } else if (Math.abs(u - lastU) > lay.loop / 2) {
        // wrapped along the hidden return to the tail, past the preset switch: a one-sided sorter's shoe is home
        // again; with exits on both sides the switch puts it on its preset edge
        shoes.exit[i] = 0
        shoes.q[i] = s - (lay.xPre + u)
        shoes.cid[i] = 0
        if (ctl) {
          const ct = cartonAt(shoes.q[i])
          if (ct) {
            shoes.cid[i] = ct.id
            shoes.edge[i] = -exitOf(ct.dest).side
          } else if (!lay.both) shoes.edge[i] = lay.home
          else if (destLive) shoes.edge[i] = -destLive.side // between cartons: ready for the next one
        } else shoes.edge[i] = lay.both ? presetEdge : lay.home
      } else if (u > lastU) {
        const was = slatAt(lay, lastU).x
        // a shoe at rest crossing a switch point on the top run, while that exit's switch fires, slides across if
        // it waits on the edge opposite the exit
        const cur = shoes.exit[i] > 0 ? exitOf(shoes.exit[i]) : null
        if (!cur || at.x >= cur.end) {
          for (let k = 0; k < lay.exits.length; k++) {
            const e = lay.exits[k]
            if (!(was < e.sw && at.x >= e.sw) || shoes.edge[i] !== -e.side) continue
            let fire
            if (ctl) {
              const ct = shoes.cid[i] ? cartonOf(shoes.cid[i]) : null
              fire = !!ct && ct.ok && ct.dest === e.n
            } else fire = divert[k]
            if (fire) {
              shoes.exit[i] = e.n
              shoes.edge[i] = e.side
              break
            }
          }
        }
      }
      shoes.lastU[i] = u

      let z = shoes.edge[i] * lay.zEdge
      if (shoes.exit[i] > 0) {
        const e = exitOf(shoes.exit[i])
        if (e === null) {
          shoes.exit[i] = 0 // its exit went away with a param edit
          if (!lay.both) shoes.edge[i] = lay.home
          z = shoes.edge[i] * lay.zEdge
        } else if (at.t <= 0) {
          // across the deck from the edge opposite the exit to the exit's edge; past the top run it stays across
          const f = Math.min(Math.max((at.x - e.sw) / lay.span, 0), 1)
          z = e.side * lay.zEdge * (2 * f - 1)
        }
      }
      // the shoe stands on the slat top, so it turns with the slat round the sprockets
      ctx.setSubPose('shoe', { position: [at.x + half * Math.sin(at.t), at.y + half * Math.cos(at.t), z], rotation: [0, 0, -at.t] }, i)
    }

    if (ctl) {
      // a carton whose back has passed its exit's switch point is sorted; one not sorted is done with once its back
      // has passed the last exit's
      let pulse = false, noSort = false
      const lastSw = lay.exits.length ? lay.exits[lay.exits.length - 1].sw : lay.xEye
      const keep = []
      for (let c = 0; c < shoes.cartons.length; c++) {
        const ct = shoes.cartons[c]
        if (ct.qr !== null) {
          const back = s - ct.qr
          const e = ct.ok ? exitOf(ct.dest) : null
          if (e && back >= e.sw + TRACK_M + 0.02) {
            shoes.sorted = e.n
            pulse = true
            continue
          }
          if (!e && back >= lastSw + TRACK_M + 0.02) {
            noSort = true
            continue
          }
        }
        keep.push(ct)
      }
      shoes.cartons = keep
      if (ctx.params.sortedExitTag) ctx.writeTag(ctx.params.sortedExitTag, shoes.sorted)
      if (ctx.params.sortPulseTag) ctx.writeTag(ctx.params.sortPulseTag, pulse)
      if (ctx.params.noSortTag) ctx.writeTag(ctx.params.noSortTag, noSort)
    } else shoes.eye = ctx.sense('eye').hit === true // with PLC outputs the eye is only the program's input
    if (ctx.params.inductTag) ctx.writeTag(ctx.params.inductTag, shoes.eye)
  },
})

// The covers' curb: each side's segments stand in the cover, except where they meet one of that side's exit
// openings. There they are parked inside the deck slab, under the deck top and inside its edge, where no cargo can
// touch them. Every segment is posed every step (an unposed copy goes back to its rest place in the cover).
function poseCurbs(ctx, lay) {
  for (let sd = -1; sd <= 1; sd += 2) {
    const link = sd < 0 ? 'curbL' : 'curbR'
    const m = ctx.arrayCount(link)
    if (m <= 0) continue
    const seg = lay.L / m
    for (let j = 0; j < m; j++) {
      const x0 = -lay.L / 2 + j * seg, x1 = x0 + seg
      let open = false
      for (let k = 0; k < lay.exits.length && !open; k++) {
        const e = lay.exits[k]
        open = e.open && e.side === sd && x0 < e.o1 - 1e-4 && x1 > e.o0 + 1e-4
      }
      const pos = open ? [(x0 + x1) / 2, -0.0275, sd * (lay.W / 2 - COVER_W / 2 - 0.005)] : [(x0 + x1) / 2, (COVER_H - 0.01) / 2, sd * (lay.W / 2 + COVER_W / 2)]
      ctx.setSubPose(link, { position: pos, rotation: [0, 0, 0] }, j)
    }
  }
}
