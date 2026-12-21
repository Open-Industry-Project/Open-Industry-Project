export const layout = [
  ['machine', '04-telescope', [0, 1, 0]],
  ['feed', 'belt', [-1, 1, 0], { speed: 1.1 }],
  ['pack', 'oip.box', [-1.5, 1.12, 0], { length: 0.32, width: 0.24, height: 0.24, mass: 2 }],
]
export const watch = ['Trip', 'BeltRun', 'PassedTip', 'Delivered']
const blocked = travel => ({ plc, t, pos, near, assert }) => {
  near(t.BoomM, travel)
  near(pos('pack')[0], -1.5, 0.002)
  assert.ok(plc.Trip && !t.Docked && !plc.BeltRun)
  return t
}
export const tests = {
  normal: [[120, ({ t, plc, assert }) => { assert.ok(t.BoomM > 0.5 && !plc.BeltRun); return t.BoomM }],
    [250, ({ t, plc, assert }) => { assert.ok(t.Docked && plc.BeltRun); return t }],
    [800, ({ plc, pos, t, near, assert }) => {
      near(t.BoomM, 0)
      assert.ok(t.BoomBeltM > 2)
      const p = pos('pack')
      assert.ok(plc.Delivered && !plc.Trip && p[0] > 1.4 && p[1] > 0.78)
      return p
    }]],
  1: [[350, blocked(0)]],
  2: [[350, blocked(0.9)]],
}
export const edit = { at: 150, from: 'previous(travel) > 0.6', to: 'previous(travel) > 0.8',
  check(a, b) {
    b.assert.ok(a.t.SlowZone && !b.t.SlowZone)
    b.near(a.t.BoomM, b.t.BoomM)
    return b.t
  } }
