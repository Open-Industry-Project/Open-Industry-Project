export const layout = [
  ['machine', '06-fill', [0, 1, 0]],
  ['carton', 'oip.box', [0, 1.15, 0], { length: 0.18, width: 0.18, height: 0.3, mass: 0.1 }],
]
export const watch = ['Valve', 'Filled', 'Trip']
export const tests = {
  normal: [[125, ({ t, near }) => { near(t.FlowLps, 0.25); near(t.Liters, 0.245, 0.01); return t }],
    [325, ({ t, plc, near, assert }) => {
      near(t.Liters, 0.5, 0.004)
      near(t.ProductKg, 0.6, 0.004)
      near(t.ScaleKg, t.ProductKg, 0.002)
      assert.ok(t.Closed && !t.Overfill && plc.Filled && !plc.Trip)
      near(t.SpilledL, 0)
      return t
    }]],
  1: [[325, ({ t, plc, near, assert }) => {
    near(t.Liters, 0.55)
    near(t.ScaleKg, 0.65, 0.002)
    near(t.SpilledL + t.Liters, 0.745, 0.01)
    assert.ok(plc.Trip && !plc.Valve && !t.Closed && t.Overfill)
    return t
  }]],
  2: [[125, ({ t, plc, assert }) => { assert.ok(plc.Trip && !plc.Filled && t.Liters === 0 && t.Closed && Math.abs(t.ScaleKg - 0.1) < 0.002); return t }]],
}
export const edit = { at: 180, from: 'volume > 0.52', to: 'volume > 0.35',
  check(a, b) {
    b.assert.ok(!a.t.Overfill && b.t.Overfill)
    b.near(a.t.Liters, b.t.Liters)
    return b.t
  } }
