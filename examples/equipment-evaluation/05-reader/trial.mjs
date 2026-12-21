export const dependencies = ['oip.box']
export const layout = [
  ['machine', '05-reader', [0, 1, 0]],
  ['feed', 'belt', [0.6, 1, 0], { span: 5, speed: 0.6 }],
  ['laser', 'oip.barcode-scanner', [0, 0, 0], { surfaceHeight: 1, width: 1.18,
    codeTag: 'Barcode', labelTag: 'Printed', countTag: 'Reads', readTag: 'ScanPulse' }, Math.PI / 2],
  ['source', 'oip.box-spawner', [-1.2, 1.4, 0], { boxesPerMinute: 40, release: 'enable',
    runTag: 'Spawn', countTag: 'Made', length: 0.3, width: 0.28, height: 0.25,
    mixAttribute: 'code,uid', mixValues: '001|1,002|3007,003|false' }],
]
export const watch = ['Good', 'Wrong', 'Missed', 'Made', 'Reads', 'LastLabel', 'Confirmed']
const missed = ({ plc, assert }) => {
  assert.ok(plc.Missed === 3 && plc.Good === 0 && plc.Reads === 3 && plc.Confirmed === 0)
  return plc
}
export const tests = {
  normal: [[200, ({ all, plc, t, assert }) => {
    assert.equal(all.laser.Printed, '001')
    assert.equal(plc.LastLabel, '001')
    assert.ok(t.Match && t.Accepted && t.RadioID === 1)
    return t
  }],
    [350, ({ t, assert }) => { assert.ok(t.Mismatch && t.RadioID === 3007); return t }],
    [600, ({ plc, t, assert }) => {
      assert.deepEqual(Object.fromEntries(watch.map(k => [k, plc[k]])), { Good: 1, Wrong: 1, Missed: 1, Made: 3, Reads: 3, LastLabel: '003', Confirmed: 1 })
      assert.equal(t.Decisions, 3)
      return plc
    }]],
  1: [[600, missed]],
  2: [[600, missed]],
}
export const edit = { at: 202, from: 'label == radio', to: 'label == radio && radio >= 2',
  check(a, b) {
    b.assert.ok(a.t.Match && !b.t.Match && b.t.RadioID === 1 && b.t.Decisions === 1)
    return b.t
  } }
