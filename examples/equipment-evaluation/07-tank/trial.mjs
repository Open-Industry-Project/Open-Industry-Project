export const layout = [['machine', '07-tank', [0, 0, 0]]]
export const watch = ['Heater', 'Trip', 'AtSetpoint']
export const tests = {
  normal: [[4000, ({ t, near, assert }) => {
    near(t.BathC, 20 + 150 * (1 - Math.exp(-0.04 * 40 / 20.9)), 0.02)
    assert.ok(t.ProbeC < t.BathC && t.PowerKW === 6)
    return t
  }], [20000, ({ t, plc, near, assert }) => {
    near(t.BathC, 45, 0.1)
    near(t.PowerKW, 1, 0.08)
    assert.ok(plc.AtSetpoint && !plc.Trip)
    return t
  }]],
  1: [[3000, ({ t, plc, assert }) => { assert.ok(plc.Trip && t.BathC === 20 && plc.Heater === 0); return t }]],
  2: [[14000, ({ t, plc, assert }) => {
    assert.ok(plc.Trip && t.HighLimit && t.ProbeC === 20 && t.BathC > 49 && t.PowerKW === 0)
    return t
  }]],
}
export const edit = { at: 6000, from: 'ambient >= 42', to: 'ambient >= 35',
  check(a, b) {
    b.assert.ok(!a.t.Warm && b.t.Warm)
    b.near(a.t.BathC, b.t.BathC)
    return b.t
  } }
