export const layout = [
  ['machine', '09-store', [0, 0, 0]],
  ['tote', 'oip.box', [0, 0.42, 0], { length: 0.34, width: 0.3, height: 0.24, mass: 5 }],
]
export const watch = ['Phase', 'Stored', 'Retrieved', 'Finished', 'Trip', 'Latch']
function rack(x, y, z, beam) {
  return ({ t, pos, plc, near, assert }) => {
    const p = pos('tote')
    p.forEach((v, i) => near(v, [x, y, z][i], 0.01))
    assert.ok(t[beam] && !t.Holding && !plc.Trip && !plc.Latch)
    return p
  }
}
export const tests = {
  normal: [[550, rack(1, 1.22, 0.68, 'HighA')], [1800, rack(2, 0.42, 0.68, 'LowB')],
    [2800, s => {
      s.assert.ok(s.plc.Finished && s.plc.Stored === 2 && s.plc.Retrieved === 2)
      return rack(0, 0.42, 0, 'AtDock')(s)
    }]],
  1: [[250, ({ plc, t, assert }) => { assert.ok(plc.Trip && !plc.Latch && t.AtDock); return plc }]],
  2: [[550, ({ plc, t, assert }) => { assert.ok(plc.Trip && plc.Latch && t.Holding && !t.InRack && t.Z > 0.67); return plc }]],
}
export const edit = { at: 265, from: 'previous(pz) > 0.2', to: 'previous(pz) > 0.48',
  check(a, b) {
    b.assert.ok(a.t.NearRack && !b.t.NearRack && b.t.OnFork)
    b.near(a.t.Z, b.t.Z)
    return b.t
  } }
