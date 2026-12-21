export const layout = [
  ['machine', '02-index', [0, 0.8, 0]],
  ['pack', 'oip.box', [0.4, 0.9, 0], { length: 0.2, width: 0.2, height: 0.2, mass: 1 }],
]
export const watch = ['Target', 'Visits', 'IndexTimeout', 'Done']
const station = (angle, x, z) => ({ t, pos, near, assert }) => {
  assert.ok(t.InPosition)
  near(t.AngleDeg, angle, 0.1)
  const p = pos('pack')
  near(p[0], x, 0.025)
  near(p[2], z, 0.025)
  return p
}
export const tests = {
  normal: [[145, station(90, 0, -0.4)], [282, station(180, -0.4, 0)], [420, station(270, 0, 0.4)],
    [900, s => { s.assert.ok(s.plc.Done && s.plc.Visits === 7 && s.t.Locked); return station(0, 0.4, 0)(s) }]],
  1: [[300, ({ t, plc, assert }) => { assert.ok(plc.IndexTimeout && t.Pocket === 0); return plc }]],
  2: [[300, ({ t, plc, assert }) => { assert.ok(plc.IndexTimeout && t.Pocket === 1 && !t.Locked); return t }]],
}
export const edit = { at: 75, from: 'angle > 30', to: 'angle > 60',
  check(a, b) {
    b.assert.ok(a.t.ClearOfHome && !b.t.ClearOfHome)
    b.near(a.t.AngleDeg, b.t.AngleDeg)
    return b.t
  } }
