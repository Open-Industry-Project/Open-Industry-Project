export const layout = [
  ['machine', '08-arm', [0, 0, 0]],
  ['pack', 'oip.box', [0.95, 0.35, 0], { length: 0.26, width: 0.24, height: 0.24, mass: 1 }],
]
export const watch = ['Phase', 'Trip', 'Suction', 'Placed']
export const tests = {
  normal: [[125, ({ pos, t, near, assert }) => {
    const p = pos('pack')
    near(p[1], 0.35 + 0.45 * Math.sin(0.6), 0.002)
    near(t.Q2 + t.Q3, 0)
    assert.ok(t.ToolEye && t.Holding)
    return p
  }], [220, ({ t, pos, assert }) => {
    assert.ok(t.Q6 > 1.19 && t.ToolEye)
    const [x, y, z] = pos('pack')
    assert.ok(x > 0.45 && y > 0.59 && z < -0.45)
    return [x, y, z]
  }], [525, ({ t, assert }) => {
    assert.ok(!t.Holding && t.Q4 > 0.2 && t.Q5 > 0.15 && t.Q6 > 0.5)
    return t
  }], [800, ({ plc, pos, near, assert }) => {
    const [x, y, z] = pos('pack')
    near(x, 0, 0.01)
    near(z, -0.95, 0.01)
    near(y, 0.35, 0.002)
    assert.ok(plc.Phase === 7 && plc.Placed && !plc.Trip)
    return [x, y, z]
  }]],
  1: [[300, ({ t, plc, pos, near, assert }) => {
    assert.ok(!t.Holding && t.ToolEye && t.Q2 === 0)
    assert.ok(plc.Trip && !plc.Placed && plc.Phase === 1)
    near(pos('pack')[0], 0.95, 0.005)
    return plc
  }]],
  2: [[350, ({ plc, pos, assert }) => {
    assert.ok(plc.Trip && !plc.Placed && plc.Phase === 2 && pos('pack')[1] < 0.4)
    return plc
  }]],
}
export const edit = { at: 110, from: 'previous(b) > 0.48', to: 'previous(b) > 0.56',
  check(a, b) {
    b.assert.ok(a.t.LiftClear && !b.t.LiftClear && b.t.ToolEye)
    b.near(a.t.Q2, b.t.Q2)
    return b.t
  } }
