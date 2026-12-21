export const layout = [
  ['machine', '01-reject', [0, 0.8, 0]],
  ['pack', 'oip.box', [0, 0.92, 0], { length: 0.28, width: 0.24, height: 0.24, mass: 2 }],
]
export const watch = ['Stage', 'Tripped', 'Complete', 'Solenoid', 'ContactSeen']
export const tests = {
  normal: [[30, ({ t, assert }) => { assert.ok(t.AtReject && !t.Retracted && t.OnShoe && !t.Blocked); return t.StrokeM }],
    [90, ({ pos, assert }) => { assert.ok(pos('pack')[2] > 0.44); return pos('pack') }],
    [220, ({ plc, t, assert }) => { assert.ok(t.Retracted && plc.Complete && !plc.Tripped && plc.ContactSeen && !t.OnShoe); return plc }]],
  1: [[200, ({ t, pos, near, assert }) => { assert.ok(t.RejectFault && !t.AirOK && t.Retracted); near(pos('pack')[2], 0, 0.002); return t }]],
  2: [[105, ({ t, plc, assert }) => { assert.ok(plc.Tripped && !t.Extended && t.StrokeM > 0.6); return t }],
    [220, ({ plc, t, assert }) => { assert.ok(plc.Tripped && !plc.Complete && t.Retracted); return plc }]],
  3: [[70, ({ t, plc, near, assert }) => {
    assert.ok(t.Blocked && t.AirOK && plc.ContactSeen && t.StrokeM > 0.1 && t.StrokeM < 0.2)
    near(t.StrokeM, t.TargetM)
    return t
  }], [220, ({ t, pos, plc, assert }) => {
    assert.ok(plc.Tripped && !plc.Complete && t.Retracted && pos('pack')[2] < 0.2)
    return plc
  }]],
}
export const edit = { at: 40, from: 'air >= minimumAir', to: 'air >= minimumAir + 2',
  check(a, b) {
    b.assert.ok(a.t.AirOK && !b.t.AirOK && b.t.StrokeM > 0.24)
    b.near(a.t.StrokeM, b.t.StrokeM)
    return b.t
  } }
