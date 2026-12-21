const pallet = (n, x, mass) => [
  ['base' + n, 'oip.pallet', [x, 1.0675, 0]],
  ...[-0.22, 0.22].map((z, i) => ['pack' + n + i, 'oip.box', [x, 1.435, z],
    { length: 0.85, width: 0.4, height: 0.6, mass }]),
]
export const layout = [
  ['machine', '10-line', [0, 1, 0]],
  ['feed', 'belt', [-4.1, 1, 0], { span: 5.8, width: 1.4, speed: 0.5, ramp: 0.3, meters: 'FeedM' }],
  ['exit', 'belt', [2.8, 1, 0], { span: 3.2, width: 1.4, speed: 0.5, ramp: 0.3, meters: 'ExitM' }],
  ['wrapper', 'wrapper', [0, 1, 0], {}, -Math.PI / 2],
  ['dispatch', 'oip.despawner', [3.45, 1, 0], { length: 0.8, width: 1.8, height: 1.2,
    countOnly: 'oip.pallet', countTag: 'Shipped' }],
  ...pallet(1, -2, 10), ...pallet(2, -5.85, 12),
]
export const watch = ['BeltRun', 'Phase', 'LastKg', 'Packed', 'Shipped', 'Wrapping', 'Trip', 'Finished']
export const tests = {
  normal: [[500, ({ plc, pos, near, assert }) => {
    near(plc.LastKg, 40, 0.1)
    near(pos('base1')[0], 0, 0.06)
    assert.ok(plc.Wrapping && !plc.BeltRun)
    return plc
  }], [1400, ({ plc, assert }) => { assert.equal(plc.Packed, 1); return plc }],
    [3500, ({ t, plc, frame, near, assert }) => {
      near(plc.LastKg, 44, 0.1)
      assert.ok(plc.Finished && !plc.Trip && !plc.BeltRun)
      assert.equal(t.Verified, 2)
      assert.equal(plc.Packed, 2)
      assert.equal(plc.Shipped, 2)
      assert.equal(frame.partIds.length, 0)
      return plc
    }]],
  1: [[700, ({ plc, assert }) => { assert.ok(plc.Trip && !plc.BeltRun && !plc.Packed && !plc.Shipped); return plc }]],
  2: [[1800, ({ plc, t, assert }) => {
    assert.ok(plc.Packed === 1 && !plc.Shipped && plc.Trip && !plc.BeltRun && !t.Verified)
    return plc
  }]],
}
export const edit = { at: 550, from: 'previous(kg) <= 46', to: 'previous(kg) <= 39.5', end: 3500,
  outcome({ plc, pos, assert, near }) {
    assert.ok(plc.Trip && !plc.Finished && !plc.BeltRun)
    assert.equal(plc.Shipped, 1)
    near(pos('base2')[0], 0, 0.06)
    return plc
  },
  check(a, b) {
    b.assert.ok(a.t.WeightOK && !b.t.WeightOK && b.plc.Wrapping)
    b.near(a.t.GrossKg, b.t.GrossKg)
    return b.t
  } }
