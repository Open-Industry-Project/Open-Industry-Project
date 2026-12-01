// Spiral Conveyor — a slat bed wound round a centre column, lifting (or lowering) product between two levels in a
// small floor space. The host builds the ramp's collider, its wound guards and its two snap ends from the params
// `conveyor.helix` names (conveyor.bed 'helix'); geometry(g, p) draws the same ramp, and react(ctx) turns the bed
// about the column at the rate that runs its centreline at the set speed. The host adds the climb, so cargo
// rides up the ramp as it turns with it.
//
// This is the part's source. `npm run build-parts` writes behavior.ts (this script as the app ships it, with the
// _shared/ modules it imports joined in and `manifest` left out) and rig.json (the manifest).

import { commandedSpeed, conveyorDrive, driveAgain, driveFeedbackParams, driveRampParams, publishDrive, rampedSpeed } from '../_shared/conveyorDrive.js'
import { frictionParam } from '../_shared/conveyorFriction.js'
import { METRIC_ONLY, reportSpeed, speedFpmTagParam, speedUnitParams } from '../_shared/conveyorUnits.js'
import { guardHeightOf, guardHeightParam } from '../_shared/guardHeight.js'
import { LEAD, heightAt, helixOf, helixOmega, pointAt, stations } from '../_shared/helix.js'

// the baked footprint of the default ramp: outer radius plus frame, out to the lead tips
const REACH = Math.hypot(0.5 + 0.6 + 0.03, LEAD)

const drive = conveyorDrive() // the ramp, the pulse and the encoder, remembered between steps

definePart({
  manifest: {
    id: 'oip.spiral-conveyor',
    name: 'Spiral Conveyor',
    category: 'Equipment',
    conveyor: {
      bed: 'helix',
      surface: 'belt',
      speedParam: 'speed',
      frictionParam: 'friction',
      reverseParam: 'reverse',
      helix: { innerRadiusParam: 'innerRadius', widthParam: 'width', turnsParam: 'turns', heightParam: 'rise', inletLeadParam: 'inletLead', outletLeadParam: 'outletLead', clockwiseParam: 'clockwise' },
    },
    geometry: { kind: 'drawn', bounds: { length: 2 * REACH, width: 2 * REACH, top: 3.2 }, conveys: true },
  },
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
