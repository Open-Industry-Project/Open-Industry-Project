export const layout = [
  ['machine', '03-lift', [0, 0, 0]],
  ['pack', 'oip.box', [0, 0.627, 0], { length: 0.5, width: 0.4, height: 0.3, mass: 20 }],
]
export const watch = ['Phase', 'Trip', 'Returned', 'RaiseLift']
function deck(q) {
  return ({ t, pos, near }) => {
    near(t.LiftRad, q)
    const height = 0.18 + 1.2 * Math.sin(0.25 + q)
    near(t.DeckM, height)
    near(pos('pack')[1], height + 0.15, 0.003)
    near(t.LiftKg, 20, 0.15)
    return t
  }
}
export const tests = {
  normal: [[45, deck(0)], [315, deck(0.7)], [630, s => { s.assert.ok(s.plc.Returned && !s.plc.Trip); return deck(0)(s) }]],
  1: [[200, ({ plc, t, assert }) => { assert.ok(t.Overload && plc.Trip && t.LowerLimit); return plc }]],
  2: [[275, ({ t, assert }) => { assert.ok(!t.UpperLimit && t.DeckM > 1.15); return t }],
    [620, ({ plc, assert }) => { assert.ok(plc.Trip && plc.Returned); return plc }]],
}
export const edit = { at: 150, from: 'previous(q) > 0.2', to: 'previous(q) > 0.5',
  check(a, b) {
    b.assert.ok(a.t.AboveGuard && !b.t.AboveGuard)
    b.near(a.t.DeckM, b.t.DeckM)
    return b.t
  } }
