// Spiral Conveyor — a slat bed wound round a centre column, lifting (or lowering) product between two levels in a
// small floor space. The host builds the ramp's collider, its wound guards and its two snap ends from the params
// `conveyor.helix` names (conveyor.bed 'helix'); geometry(g, p) draws the same ramp, and react(ctx) turns the bed
// about the column at the rate that runs its centreline at the set speed. The host adds the climb, so cargo
// rides up the ramp as it turns with it.
//
// This is the part's source. `npm run build-parts` writes behavior.ts (this script as the app ships it, with the
// _shared/ modules it imports joined in and `manifest` left out) and rig.json (the manifest).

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
function driveAgain(ctx, drive, target) {
  if (drive.driven !== target) ctx.again()
}

// ---- from examples/parts/_shared/conveyorFriction.js ----
/** The `friction` param, with the surface's default grip against a carton. */
function frictionParam(carton) {
  return {
    friction: { type: 'number', default: carton, min: 0, step: 0.01, label: 'Friction', desc: 'Grip between the running surface and a standard carton, the figure a belt datasheet quotes. A smooth PVC belt is about 0.4, a rough-top incline belt about 0.9 and a low-friction plastic modular belt about 0.2, made for product to slide while it accumulates. Bare steel rollers are about 0.4. Other cargo grips by its own friction against the same surface.' },
  }
}

// ---- from examples/parts/_shared/guardHeight.js ----
/** the guard height every conveyor had before it was a setting (core GUARD_HEIGHT), and the default */
const GUARD_HEIGHT = 0.15
/** A photo eye seated on a guard stands this far above the conveying surface (its housing is 0.16 m tall, seated
 *  0.02 m below the surface, plus 5 mm). A guard lower than this has its top return left off where an eye stands, or
 *  the return would pass through the eye's housing. */

function guardHeightParam(group) {
  return {
    guardHeight: { type: 'number', default: GUARD_HEIGHT, min: 0.06, max: 0.5, step: 0.01, label: 'Guard height (m)', ...(group ? { group } : {}), desc: 'How far the side guards stand above the conveying surface. Lower them to see and reach a small product, raise them for tall cartons on a fast line. Each conveyor keeps its own height, so two that meet with different heights show a step at the joint. A photo eye mounted on a guard looks across 0.08 m above the surface: over a guard lower than that, through a hole in a taller one.' },
  }
}

/** The guard height at these params, rounded to a tenth of a millimetre so the default is the literal 0.15 the pooled
 *  guard templates are shared by. */
function guardHeightOf(p) {
  var h = typeof p.guardHeight === 'number' && p.guardHeight > 0 ? p.guardHeight : GUARD_HEIGHT
  return Math.round(h * 1e4) / 1e4
}

/** The underside of the guard's 5 mm top return, rounded so the default is the literal 0.145. */

// ---- from examples/parts/_shared/helix.js ----
var EASE = Math.PI / 4

function num(v, dflt) {
  return typeof v === 'number' && isFinite(v) ? v : dflt
}

/** the default length of each lead (m) */
var LEAD = 0.4

/** the ramp's shape from the part's params, clamped as the host clamps them */
function helixOf(p) {
  var turns = Math.min(Math.max(num(p.turns, 3), 0.25), 12)
  var sweep = turns * 2 * Math.PI
  var ease = Math.min(EASE, sweep / 4)
  var innerRadius = Math.max(0.05, num(p.innerRadius, 0.5))
  var width = Math.max(0.1, num(p.width, 0.6))
  var rise = Math.max(0, num(p.rise, 3))
  return {
    innerRadius: innerRadius,
    width: width,
    rc: innerRadius + width / 2,
    turns: turns,
    sweep: sweep,
    ease: ease,
    rise: rise,
    hand: p.clockwise === true ? -1 : 1,
    leadIn: Math.max(0, num(p.inletLead, LEAD)),
    leadOut: Math.max(0, num(p.outletLead, LEAD)),
    // dh/dt between the eased ends (m per rad)
    k: sweep - ease > 0 ? rise / (sweep - ease) : 0,
  }
}

/** surface height above the inlet at angle t along the flow */
function heightAt(h, t) {
  var T = h.sweep, e = h.ease, k = h.k
  var c = Math.min(Math.max(t, 0), T)
  if (c < e) return (k * c * c) / (2 * e)
  if (c > T - e) return k * (T - e - ((T - c) * (T - c)) / (2 * e))
  return k * (c - e / 2)
}

/** the centreline point at angle t, offset `off` metres outward from it */
function pointAt(h, t, off) {
  var r = h.rc + (off || 0)
  return [r * Math.cos(t), heightAt(h, t), -h.hand * r * Math.sin(t)]
}

/** the plan flow direction at angle t */
function tangentAt(h, t) {
  return [-Math.sin(t), 0, -h.hand * Math.cos(t)]
}

/** the outward plan direction at angle t */
function radialAt(h, t) {
  return [Math.cos(t), 0, -h.hand * Math.sin(t)]
}

/** the bed's turn rate (rad/s, positive counter-clockwise from above) that runs the full-slope stretch at `speed` */
function helixOmega(h, speed) {
  return (h.hand * speed) / Math.max(Math.hypot(h.rc, h.k), 1e-3)
}

/**
 * The centreline from the inlet lead's tip to the outlet lead's tip, a point every `stepDeg` degrees round the ramp:
 * each station is { p: centre, r: outward plan direction, s: distance along the centreline }.
 */
function stations(h, stepDeg) {
  var out = []
  var n = Math.max(4, Math.ceil((h.sweep * 180) / Math.PI / stepDeg))
  var r0 = radialAt(h, 0), t0 = tangentAt(h, 0)
  var c0 = pointAt(h, 0, 0)
  // the leads in steps as long as the ramp's, so a slat bed keeps one pitch along them
  var stepLen = (h.rc * stepDeg * Math.PI) / 180
  var ni = h.leadIn > 0 ? Math.max(1, Math.round(h.leadIn / stepLen)) : 0
  for (var j = 0; j < ni; j++) {
    var back = h.leadIn * (1 - j / ni)
    out.push({ p: [c0[0] - t0[0] * back, c0[1], c0[2] - t0[2] * back], r: r0, s: h.leadIn - back })
  }
  var s = h.leadIn
  var prev = c0
  for (var i = 0; i <= n; i++) {
    var t = (h.sweep * i) / n
    var c = pointAt(h, t, 0)
    if (i > 0) s += Math.hypot(c[0] - prev[0], c[1] - prev[1], c[2] - prev[2])
    out.push({ p: c, r: radialAt(h, t), s: s })
    prev = c
  }
  var no = h.leadOut > 0 ? Math.max(1, Math.round(h.leadOut / stepLen)) : 0
  if (no > 0) {
    var te = tangentAt(h, h.sweep), re = radialAt(h, h.sweep)
    for (var q = 1; q <= no; q++) {
      var d = (h.leadOut * q) / no
      out.push({ p: [prev[0] + te[0] * d, prev[1], prev[2] + te[2] * d], r: re, s: s + d })
    }
  }
  return out
}

const drive = conveyorDrive() // the ramp, the pulse and the encoder, remembered between steps

definePart({
  params: {
    innerRadius: { type: 'number', default: 0.5, min: 0.25, max: 3, step: 0.05, label: 'Inner radius (m)', group: 'Size', desc: 'Radius of the INNER edge of the slat bed, measured from the centre column axis. A tight radius on a wide bed makes the inside of the ramp steep, which long product can tip on.' },
    width: { type: 'number', default: 0.6, min: 0.3, max: 1.5, step: 0.05, label: 'Bed width (m)', group: 'Size', desc: 'Width of the slat bed from the inner edge to the outer one. Match it to the conveyors at the inlet and outlet so their guards line up.' },
    turns: { type: 'number', default: 3, min: 0.5, max: 6, step: 0.05, label: 'Turns', group: 'Size', desc: 'How many times the bed winds round the column between inlet and outlet, which also sets the angle the outlet leaves at: 2.5 sends it out opposite the inlet. More turns at the same rise make a gentler slope but a longer, slower trip. Drag the dot on the outlet edge round the column; it holds on quarter turns while part snap (N) is on.' },
    rise: { type: 'number', default: 3, min: 0, max: 10, step: 0.05, label: 'Rise (m)', group: 'Size', handle: { kind: 'helix' }, desc: 'Height from the inlet surface to the outlet surface. Each turn climbs rise / turns, which must clear your tallest product plus the 0.15 m deck, or product hits the turn above.' },
    // both leads were one `lead` before they were two: a scene saved then gives its value to each
    inletLead: { type: 'number', default: LEAD, formerly: 'lead', min: 0, max: 3, step: 0.05, label: 'Inlet lead (m)', group: 'Size', desc: 'Length of the flat straight section before the ramp starts. The inlet snap end sits at its tip, so a straight conveyor butts on square and level. Drag the dot on its tip to change it.' },
    outletLead: { type: 'number', default: LEAD, formerly: 'lead', min: 0, max: 3, step: 0.05, label: 'Outlet lead (m)', group: 'Size', desc: 'Length of the flat straight section after the ramp ends, at the top. The outlet snap end sits at its tip; a conveyor snapped there moves with it. Drag the dot on its tip to change it.' },
    clockwise: { type: 'boolean', default: false, label: 'Winds clockwise', group: 'Size', desc: 'Wind clockwise seen from above (product turns right as it climbs). Off winds counter-clockwise. The inlet stays where it is; the outlet moves round to the other side.' },
    ...speedUnitParams(0.5),
    speed: { type: 'number', unit: 'm/s', ...METRIC_ONLY, default: 0.5, min: -2, max: 2, step: 0.05, label: 'Speed', desc: 'Slat speed along the centreline. Positive carries product UP from the inlet to the outlet; negative runs the spiral DOWN, from the outlet to the inlet. A program can command it through the speed tag below.' },
    ...driveRampParams(0.5, 0.5),
    ...frictionParam(0.9),
    // Engine storage, never an Inspector field: the snap flips it when it mates two ends that both discharge into the
    // junction, since spinning a spiral cannot swap its ends. react() folds it into the speed.
    reverse: { type: 'boolean', default: false, hidden: true, label: 'Reversed (snap-owned)' },
    beltTexture: {
      type: 'enum', default: 'slats', label: 'Bed surface',
      desc: 'What the bed looks like. Slats is the plastic slat chain most spirals run; Belt is a plain belt fabric. Both scroll at the conveyor speed while it runs.',
      options: [
        { value: 'slats', label: 'Slats' },
        { value: 'standard', label: 'Belt' },
      ],
    },
    ...guardHeightParam('Guards'),
    standHeight: { type: 'number', default: 0.8, min: 0.1, max: 3, step: 0.01, rest: 'surfaceBelow', label: 'Inlet height (m)', desc: 'Height of the inlet surface above whatever is beneath it, which sets where the column and the lead legs stand. The host fills it in when you drop or snap the spiral.' },
    speedTag: { type: 'tag', ...METRIC_ONLY, dir: 'in', stType: 'REAL', setpointFor: 'speed', default: '', label: 'Speed tag', group: 'Comms', desc: 'The program commands slat speed here, replacing the Speed field above. Once BOUND it takes over even if no program drives it, and an undriven tag reads 0, so a half-wired spiral sits still.' },
    ...speedFpmTagParam('Comms'),
    runTag: { type: 'tag', dir: 'in', stType: 'BOOL', onlyWhenDriven: true, default: '', label: 'Run tag (runs while true)', group: 'Comms', desc: 'Start/stop gate: false forces the speed to 0. It only takes effect once a program DRIVES it, so binding it alone does not stop the spiral.' },
    runningTag: { type: 'tag', dir: 'out', stType: 'BOOL', default: '', label: 'Running tag (true while moving)', group: 'Comms', desc: 'True whenever the slats are actually moving, gates included.' },
    ...driveFeedbackParams(0.5, 'Comms'),
  },
  geometry(g, p) {
    var h = helixOf(p)
    var hw = h.width / 2
    var out = h.hand // the sweep's +width side is the outer edge when the ramp winds counter-clockwise
    var st = stations(h, 5)
    var path = st.map(function (s) { return s.p })
    var GH = guardHeightOf(p)
    var standH = typeof p.standHeight === 'number' && p.standHeight > 0 ? p.standHeight : 0.8
    var floorY = -standH

    // 1. SLAT BED: the conveying surface with the host's belt finish, u the distance along the centreline in metres
    // and v across it, so the slat chain ('slats' weave) or the fabric scrolls along the spiral at the conveyor's
    // speed, the way every belt bed does. Cut into strips across the bed, so its twisted top stays within a
    // millimetre of the ramp.
    var bed = g.surface()
    var STRIPS = 3
    function at(st0, off) { return [st0.p[0] + st0.r[0] * off, st0.p[1], st0.p[2] + st0.r[2] * off] }
    for (var i = 0; i + 1 < st.length; i++) {
      var a = st[i], b = st[i + 1]
      for (var k = 0; k < STRIPS; k++) {
        var o0 = -hw + 0.005 + ((h.width - 0.01) * k) / STRIPS, o1 = -hw + 0.005 + ((h.width - 0.01) * (k + 1)) / STRIPS
        var v0 = k / STRIPS, v1 = (k + 1) / STRIPS
        var p0 = at(a, o0), p1 = at(a, o1), p2 = at(b, o1), p3 = at(b, o0)
        var q = [bed.vertex(p0[0], p0[1], p0[2], a.s, v0), bed.vertex(p1[0], p1[1], p1[2], a.s, v1), bed.vertex(p2[0], p2[1], p2[2], b.s, v1), bed.vertex(p3[0], p3[1], p3[2], b.s, v0)]
        // wound so the face points up for either hand (v grows outward when the ramp winds counter-clockwise)
        if (out > 0) bed.quad(q[0], q[1], q[2], q[3])
        else bed.quad(q[0], q[3], q[2], q[1])
      }
    }
    var parts = [{ desc: bed.build(), finish: 'belt' }]

    // 2. SLAT PAN AND SIDE RAILS: the dark pan the slats run over (seen in the gaps between them) and the steel rails,
    // swept along the same centreline. The pan's top stands 30 mm under the slats, clear of their twisted tops.
    parts.push({ desc: g.sweep([[-0.07, -hw], [-0.07, hw], [-0.03, hw], [-0.03, -hw]], path, { caps: true }), finish: 'mesh' })
    function rail(sign) {
      var z0 = sign * hw, z1 = sign * (hw + 0.01), z2 = sign * (hw + 0.03)
      // the section as the curved conveyor draws its rails
      var wall = g.sweep([[-0.09, z0], [-0.09, z1], [-0.005, z1], [-0.005, z0]], path, { caps: true })
      var lip = g.sweep([[-0.005, z0], [-0.005, z2], [0, z2], [0, z0]], path, { caps: true })
      return g.merge(wall, lip)
    }
    parts.push({ desc: g.merge(rail(-1), rail(1)), finish: 'frame' })

    // 3. GUARDS: a sheet up each side, the outer one full height, the inner one along the column side. Visual only:
    // the host builds the wound guard walls from the same params (core/geometry/helixColliders.ts).
    function guard(sign, top) {
      var z0 = sign * (hw + 0.01), z1 = sign * (hw + 0.015)
      return g.sweep([[-0.005, z0], [-0.005, z1], [top, z1], [top, z0]], path, { caps: true })
    }
    parts.push({ desc: g.merge(guard(out, GH), guard(-out, GH)), finish: 'guard' })

    // 4. CENTRE COLUMN and the arms that carry the bed off it, one each quarter turn
    var colR = Math.min(0.2, Math.max(0.06, h.innerRadius - 0.2))
    var top = h.rise + 0.4
    var steel = [g.cylinder(colR, top - floorY, [0, (top + floorY) / 2, 0], { segments: 20 })]
    steel.push(g.cylinder(colR + 0.15, 0.02, [0, floorY + 0.01, 0], { segments: 20 })) // base plate
    steel.push(g.cylinder(colR + 0.03, 0.03, [0, top + 0.015, 0], { segments: 20 })) // cap
    var arms = Math.max(2, Math.round(h.turns * 4))
    for (var k = 0; k <= arms; k++) {
      var t = (h.sweep * k) / arms
      var len = h.innerRadius + h.width - colR
      var mid = pointAt(h, t, -h.rc + colR + len / 2)
      var yaw = h.hand * t // turns local +X onto the radial direction at t
      var arm = g.box([len, 0.05, 0.05], [0, 0, 0])
      steel.push(g.transform(arm, { rotate: [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)], translate: [mid[0], heightAt(h, t) - 0.115, mid[2]] }))
    }
    // the inlet lead stands on a leg pair under its tip: nothing of the spiral is below it
    if (h.leadIn > 0) {
      var tp = st[0], legTop = tp.p[1] - 0.09
      for (var side = -1; side <= 1; side += 2) {
        var off = side * (hw - 0.03)
        steel.push(g.box([0.05, legTop - floorY, 0.05], [tp.p[0] + tp.r[0] * off, (legTop + floorY) / 2, tp.p[2] + tp.r[2] * off]))
      }
    }
    // the outlet lead hangs off the column on a beam under its tip, since a leg there would stand down through the
    // turns below. The spiral carries the end of the conveyor butted to it the same way (the host drops that
    // conveyor's legs over the spiral).
    if (h.leadOut > 0) {
      var tip = st[st.length - 1].p, by = tip[1] - 0.115
      var dl = Math.hypot(tip[0], tip[2]), dxn = tip[0] / dl, dzn = tip[2] / dl
      var blen = dl - colR
      var byaw = Math.atan2(-dzn, dxn)
      var beam = g.box([blen, 0.08, 0.06], [0, 0, 0])
      steel.push(g.transform(beam, { rotate: [0, Math.sin(byaw / 2), 0, Math.cos(byaw / 2)], translate: [dxn * (colR + blen / 2), by, dzn * (colR + blen / 2)] }))
      // a cross piece under the lead's tip, its width across
      var tr = st[st.length - 1].r
      var cyaw = Math.atan2(-tr[2], tr[0])
      steel.push(g.transform(g.box([h.width, 0.05, 0.05], [0, 0, 0]), { rotate: [0, Math.sin(cyaw / 2), 0, Math.cos(cyaw / 2)], translate: [tip[0], by + 0.045, tip[2]] }))
    }
    parts.push({ desc: g.merge.apply(g, steel), finish: 'leg' })
    return parts
  },
  react(ctx) {
    // Tag precedence as on every conveyor: the speed tag replaces the speed param, the run tag gates it to 0 while a
    // program drives it, and the running tag reports the effective speed.
    const cmd = commandedSpeed(ctx)
    const running = ctx.tagDriven(ctx.params.runTag) ? ctx.readTag(ctx.params.runTag) : true
    const ramped = rampedSpeed(ctx, drive, cmd, running ? cmd.commanded : 0)
    // 'reverse' is a mounting fact the snap owns: it flips whichever speed is in force
    const speed = ramped * (ctx.params.reverse ? -1 : 1)
    reportSpeed(ctx, cmd.fpm, speed)
    if (ctx.params.runningTag) ctx.writeTag(ctx.params.runningTag, speed !== 0)
    publishDrive(ctx, drive, cmd, speed)
    // the bed turns about the column (the part origin); the host adds each facet's climb to the turn
    ctx.setArcSurfaceVelocity({ center: { x: ctx.position.x, z: ctx.position.z }, omega: helixOmega(helixOf(ctx.params), speed) })
    driveAgain(ctx, drive, running ? cmd.commanded : 0)
  },
})
