// A spiral conveyor's ramp, as the part draws and drives it. The same rule the host builds the collider and the
// snap ends from (src/core/conveyor/helixPath.ts, conveyor.bed 'helix'), restated here because part code cannot
// import the app: the ramp starts at (rc, 0, 0) flowing toward -Z, winds `turns` times about the origin's vertical
// axis (counter-clockwise from above unless `clockwise`), and rises `rise` in all. Its slope eases in from flat over
// the first 45 degrees and out over the last, so the flat leads meet it without a kink.

var EASE = Math.PI / 4

function num(v, dflt) {
  return typeof v === 'number' && isFinite(v) ? v : dflt
}

/** the default length of each lead (m) */
export var LEAD = 0.4

/** the ramp's shape from the part's params, clamped as the host clamps them */
export function helixOf(p) {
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
export function heightAt(h, t) {
  var T = h.sweep, e = h.ease, k = h.k
  var c = Math.min(Math.max(t, 0), T)
  if (c < e) return (k * c * c) / (2 * e)
  if (c > T - e) return k * (T - e - ((T - c) * (T - c)) / (2 * e))
  return k * (c - e / 2)
}

/** the centreline point at angle t, offset `off` metres outward from it */
export function pointAt(h, t, off) {
  var r = h.rc + (off || 0)
  return [r * Math.cos(t), heightAt(h, t), -h.hand * r * Math.sin(t)]
}

/** the plan flow direction at angle t */
export function tangentAt(h, t) {
  return [-Math.sin(t), 0, -h.hand * Math.cos(t)]
}

/** the outward plan direction at angle t */
export function radialAt(h, t) {
  return [Math.cos(t), 0, -h.hand * Math.sin(t)]
}

/** the bed's turn rate (rad/s, positive counter-clockwise from above) that runs the full-slope stretch at `speed` */
export function helixOmega(h, speed) {
  return (h.hand * speed) / Math.max(Math.hypot(h.rc, h.k), 1e-3)
}

/**
 * The centreline from the inlet lead's tip to the outlet lead's tip, a point every `stepDeg` degrees round the ramp:
 * each station is { p: centre, r: outward plan direction, s: distance along the centreline }.
 */
export function stations(h, stepDeg) {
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
