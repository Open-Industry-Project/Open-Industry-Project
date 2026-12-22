import { describe, expect, it } from 'vitest'
import type { RigJoint, RigLink } from '../core/parts/partPackage'
import type { PackageManifest } from '../sim/buildPackage'
import { validatePart } from '../sim/validatePart'
import type { BehaviorInput, BehaviorOutput } from '../sim/behaviorTypes'
import { stepSnapshot as snapshot, testPart } from '../sim/fixtures/behavior'
import { EMPTY_OIP_PART, behaviorFileName } from '../core/parts/oipSource'
import { canGripTag, canMagazineTag, canSpin, canTwoPositions, gripConfigKey, isReplaceableBehavior, jointPlcBehavior, jointPlcKeys, magazineConfigKey, magazineTagOf, nextPanelScript, readJointPlcConfig, readPreviousScript } from './jointPlcControl'

/** One tick with every tag it names driven by the PLC. */
const stepSnapshot = (h: number, input: BehaviorInput, dt: number) => snapshot(h, { ...input, driven: input.tags }, dt)

const feed: RigJoint = { name: 'feed', link: 'head', type: 'prismatic', axis: [0, -1, 0], min: 0, max: 0.05 }
const arm: RigJoint = { name: 'Motors-joint', link: 'Motors', type: 'revolute', axis: [0, 1, 0], min: -1, max: 1 }
const spin: RigJoint = { name: 'bit', link: 'Bit', type: 'revolute', axis: [0, 1, 0], min: 0, max: 2 * Math.PI, servo: { maxVelocity: 6, maxAccel: 12, modulo: 2 * Math.PI } }

const manifest = (joints: RigJoint[]): PackageManifest => ({
  id: 'test.drill',
  name: 'Drill',
  geometry: {
    kind: 'rig',
    links: [
      { name: 'body', shape: { kind: 'box', size: [0.2, 0.2, 0.2] }, offset: [0, 0, 0] },
      { name: 'head', parent: 'body', shape: { kind: 'box', size: [0.1, 0.1, 0.1] }, offset: [0, 0, 0] },
      { name: 'Motors', parent: 'body', shape: { kind: 'box', size: [0.1, 0.1, 0.1] }, offset: [0, 0, 0] },
      { name: 'Bit', parent: 'body', shape: { kind: 'box', size: [0.1, 0.1, 0.1] }, offset: [0, 0, 0] },
    ],
    joints,
  },
})

describe('jointPlcControl', () => {
  it('writes a script that builds, with the tags as Comms params', () => {
    const source = jointPlcBehavior('Drill', { feed: { mode: 'twoPositions', time: 1.5 } }, [feed])
    const res = validatePart(manifest([feed]), source)
    expect(res.diagnostics).toEqual([])
    const params = res.package!.params
    expect(params.feedToB).toMatchObject({ type: 'tag', dir: 'in', stType: 'BOOL', group: 'Comms' })
    expect(params.feedAtA).toMatchObject({ type: 'tag', dir: 'out' })
    expect(params.feedAtB).toMatchObject({ type: 'tag', dir: 'out' })
    expect(params.feedTime).toMatchObject({ type: 'number', default: 1.5 })
  })

  it('reads its config back, and an unrelated script has none', () => {
    const source = jointPlcBehavior('Drill', { feed: { mode: 'twoPositions', time: 2 } }, [feed])
    expect(readJointPlcConfig(source)).toEqual({ feed: { mode: 'twoPositions', time: 2, key: 'feed' } })
    expect(readJointPlcConfig('definePart({ step(ctx) {} })')).toBeNull()
  })

  it('converts hyphenated joint names to valid tag identifiers', () => {
    const config = { feed: { mode: 'twoPositions' as const, time: 1 }, 'Motors-joint': { mode: 'twoPositions' as const, time: 1 } }
    expect(jointPlcKeys(config)['Motors-joint']).toMatchObject({ toB: 'motorsJointToB', atA: 'motorsJointAtA', atB: 'motorsJointAtB', time: 'motorsJointTime' })
    const res = validatePart(manifest([feed, arm]), jointPlcBehavior('Drill', config, [feed, arm]))
    expect(res.diagnostics).toEqual([])
    expect(res.package!.params.motorsJointToB).toMatchObject({ type: 'tag', dir: 'in' })
  })

  it('drops a joint that is gone or spins, and gives the template back when none is left', () => {
    expect(canTwoPositions(spin)).toBe(false)
    const source = jointPlcBehavior('Drill', { gone: { mode: 'twoPositions', time: 1 }, bit: { mode: 'twoPositions', time: 1 } }, [feed, spin])
    expect(readJointPlcConfig(source)).toBeNull()
    expect(isReplaceableBehavior(source)).toBe(true)
  })

  it('keeps a joint\'s param keys when another joint whose name makes the same key is dropped', () => {
    const twin: RigJoint = { ...arm, name: 'motors_joint' }
    const both = { 'Motors-joint': { mode: 'twoPositions' as const, time: 1 }, motors_joint: { mode: 'twoPositions' as const, time: 1 } }
    const config = readJointPlcConfig(jointPlcBehavior('Drill', both, [arm, twin]))!
    expect(jointPlcKeys(config).motors_joint!.toB).toBe('motorsJoint2ToB')
    const { 'Motors-joint': _dropped, ...rest } = config
    const params = validatePart(manifest([arm, twin]), jointPlcBehavior('Drill', rest, [arm, twin])).package!.params
    expect(params.motorsJoint2ToB).toBeDefined()
    expect(params.motorsJointToB).toBeUndefined()
  })

  it('gives a script written before keys were kept the keys it was written with', () => {
    const source = jointPlcBehavior('Drill', { feed: { mode: 'twoPositions', time: 1 }, 'Motors-joint': { mode: 'twoPositions', time: 1 } }, [feed, arm])
    const old = source.replace(/,"key":"[A-Za-z0-9]+"/g, '')
    expect(old).not.toContain('"key"')
    expect(jointPlcKeys(readJointPlcConfig(old)!)).toEqual(jointPlcKeys(readJointPlcConfig(source)!))
  })

  it('offers Two positions only to a joint whose limits are its own numbers', () => {
    expect(canTwoPositions(feed)).toBe(true)
    expect(canTwoPositions({ ...feed, maxParam: { param: 'stroke' } })).toBe(false)
  })

  it('keeps a line break in the part name out of the code', () => {
    const source = jointPlcBehavior('Drill\nctx.boom()', { feed: { mode: 'twoPositions', time: 1 } }, [feed])
    expect(validatePart(manifest([feed]), source).diagnostics).toEqual([])
    expect(source.split('\n').some((l) => l.startsWith('ctx.boom'))).toBe(false)
  })

  it('keeps a replaced script that has a U+2028 or U+2029 in it on one line', () => {
    const own = "definePart({ params: {}, step(ctx) { ctx.setJoint('feed', 0.01) } }) // a\u2028b\u2029c"
    const written = nextPanelScript(own, 'Drill', { feed: { mode: 'twoPositions', time: 1 } }, [feed])
    expect(/[\u2028\u2029]/.test(written)).toBe(false)
    expect(readPreviousScript(written)).toBe(own)
    expect(validatePart(manifest([feed]), written).ok).toBe(true)
  })

  it('treats only the template and its own scripts as replaceable', () => {
    expect(isReplaceableBehavior(EMPTY_OIP_PART)).toBe(true)
    expect(isReplaceableBehavior(EMPTY_OIP_PART.replace('passive;', 'param size: number = 1; passive;'))).toBe(false)
    expect(isReplaceableBehavior(jointPlcBehavior('Drill', { feed: { mode: 'twoPositions', time: 1 } }, [feed]))).toBe(true)
    expect(isReplaceableBehavior("definePart({ params: {}, step(ctx) { ctx.setJoint('feed', 0.01) } })")).toBe(false)
  })

  it('restores the exact source and language when the last control goes away', () => {
    for (const source of [EMPTY_OIP_PART, EMPTY_OIP_PART.replace(/\n/g, '\r\n'), 'definePart({ params: {}, step(ctx) {}, })']) {
      expect(isReplaceableBehavior(source)).toBe(true)
      const controlled = nextPanelScript(source, 'Drill', { feed: { mode: 'twoPositions', time: 1 } }, [feed])
      expect(behaviorFileName(controlled)).toBe('behavior.oips')
      const edited = nextPanelScript(controlled, 'Drill', { feed: { mode: 'twoPositions', time: 2 } }, [feed])
      expect(nextPanelScript(edited, 'Drill', {}, [feed])).toBe(source)
    }
  })

  it('writes a JavaScript script of an older version again as OIP Script, with the same params', () => {
    const old = '// oip-panel {"feed":{"mode":"twoPositions","time":2,"key":"infeed"}}\ndefinePart({ params: {}, step(ctx) {} })\n'
    expect(isReplaceableBehavior(old)).toBe(true)
    const written = nextPanelScript(old, 'Drill', readJointPlcConfig(old)!, [feed])
    expect(behaviorFileName(written)).toBe('behavior.oips')
    const { package: pkg, diagnostics } = validatePart(manifest([feed]), written)
    expect(diagnostics).toEqual([])
    expect(Object.keys(pkg!.params)).toEqual(['infeedToB', 'infeedAtA', 'infeedAtB', 'infeedTime'])
    expect(pkg!.params.infeedTime).toMatchObject({ default: 2 })
  })

  it('ramps to B in the stroke time while the command is TRUE, reports the ends, and comes back', () => {
    const source = jointPlcBehavior('Drill', { feed: { mode: 'twoPositions', time: 0.5 } }, [feed])
    const h = testPart(source, JSON.stringify({ feedToB: 'ToB', feedAtA: 'AtA', feedAtB: 'AtB', feedTime: 0.5 }))
    const tick = (toB: boolean) =>
      stepSnapshot(h, { simTime: 0, tags: { ToB: toB } }, 1 / 60)
    let out = tick(false)
    expect(out.joints.feed).toBe(0)
    expect(out.tags).toMatchObject({ AtA: true, AtB: false })
    const half = Array.from({ length: 15 }, () => tick(true)).pop()!
    expect(half.joints.feed).toBeCloseTo(0.025, 6)
    expect(half.tags).toMatchObject({ AtA: false, AtB: false })
    for (let i = 0; i < 15; i++) out = tick(true)
    expect(out.joints.feed).toBeCloseTo(0.05, 9)
    expect(out.tags).toMatchObject({ AtA: false, AtB: true })
    for (let i = 0; i < 30; i++) out = tick(false)
    expect(out.joints.feed).toBeCloseTo(0, 9)
    expect(out.tags).toMatchObject({ AtA: true, AtB: false })
  })
})

describe('jointPlcControl: Spin', () => {
  const turn = 2 * Math.PI
  const spindle: RigJoint = { name: 'Bit-joint', link: 'Bit', type: 'revolute', axis: [0, 1, 0], min: 0, max: turn, servo: { maxVelocity: turn, maxAccel: turn * 100, modulo: turn } }

  it('writes a script that builds, with a run, a speed and an at-speed tag, and the servo declared', () => {
    const source = jointPlcBehavior('Drill', { 'Bit-joint': { mode: 'spin' } }, [spindle])
    const res = validatePart(manifest([spindle]), source)
    expect(res.diagnostics).toEqual([])
    const params = res.package!.params
    expect(params.bitJointRun).toMatchObject({ type: 'tag', dir: 'in', stType: 'BOOL', group: 'Comms' })
    expect(params.bitJointSpeed).toMatchObject({ type: 'tag', dir: 'in', stType: 'REAL', label: 'Speed (rpm)' })
    expect(params.bitJointAtSpeed).toMatchObject({ type: 'tag', dir: 'out', stType: 'BOOL' })
    // the joint's own speed (60 rpm) is the copy's default and its most
    expect(params.bitJointRpm).toMatchObject({ type: 'number', default: 60, max: 60 })
    expect(readJointPlcConfig(source)).toEqual({ 'Bit-joint': { mode: 'spin', key: 'bitJoint' } })
  })

  it('offers Spin only to a joint that spins endlessly, and drops it when the joint stops spinning', () => {
    expect(canSpin(spindle)).toBe(true)
    expect(canSpin(feed)).toBe(false)
    expect(readJointPlcConfig(jointPlcBehavior('Drill', { 'Bit-joint': { mode: 'spin' } }, [{ ...spindle, servo: undefined }]))).toBeNull()
  })

  it('writes Two positions and Spin into one script that builds', () => {
    const joints = [feed, spindle]
    const source = jointPlcBehavior('Drill', { feed: { mode: 'twoPositions', time: 1 }, 'Bit-joint': { mode: 'spin' } }, joints)
    const res = validatePart(manifest(joints), source)
    expect(res.diagnostics).toEqual([])
    expect(Object.keys(res.package!.params)).toEqual(expect.arrayContaining(['feedToB', 'bitJointRun', 'bitJointSpeed']))
  })

  it('spins at the copy\'s speed while Run is TRUE, at the PLC\'s speed when one is wired, and stops', () => {
    const source = jointPlcBehavior('Drill', { 'Bit-joint': { mode: 'spin' } }, [spindle])
    const run = (params: Record<string, unknown>, tags: (i: number) => BehaviorInput['tags'], ticks: number) => {
      const h = testPart(source, JSON.stringify({ bitJointRun: 'Run', bitJointAtSpeed: 'AtSpeed', bitJointRpm: 60, ...params }), JSON.stringify([spindle]))
      const out: BehaviorOutput[] = []
      for (let i = 0; i < ticks; i++) out.push(stepSnapshot(h, { simTime: i / 60, tags: tags(i) }, 1 / 60))
      return out
    }
    // the angle a tick turns, wrapped into [0, 2pi)
    const per = (a: number, b: number) => (((b - a) % turn) + turn) % turn
    const full = run({}, () => ({ Run: true }), 30)
    expect(per(full[28]!.joints['Bit-joint']!, full[29]!.joints['Bit-joint']!)).toBeCloseTo(turn / 60, 3)
    expect(full[29]!.tags.AtSpeed).toBe(true)
    const half = run({ bitJointSpeed: 'Speed' }, () => ({ Run: true, Speed: 30 }), 30)
    expect(per(half[28]!.joints['Bit-joint']!, half[29]!.joints['Bit-joint']!)).toBeCloseTo(turn / 120, 3)
    const stopped = run({}, (i) => ({ Run: i < 10 }), 30)
    expect(per(stopped[28]!.joints['Bit-joint']!, stopped[29]!.joints['Bit-joint']!)).toBeCloseTo(0, 6)
    expect(stopped[29]!.tags.AtSpeed).toBe(false)
  })
})

describe('jointPlcControl: Grip tag', () => {
  const hand: RigLink = { name: 'hand', parent: 'body', shape: { kind: 'frame' }, offset: [0, 0, 0], grip: { zone: { size: [0.1, 0.1, 0.1] } } }
  const withHand = (joints: RigJoint[] = []): PackageManifest => {
    const m = manifest(joints)
    return { ...m, geometry: { ...m.geometry, links: [...(m.geometry as { links: RigLink[] }).links, hand] } } as PackageManifest
  }
  const config = { [gripConfigKey('hand')]: { mode: 'grip' as const } }

  it('writes a script that builds, with a grip and a holding tag, and the gripper declared', () => {
    const source = jointPlcBehavior('Drill', config, [], [hand])
    const res = validatePart(withHand(), source)
    expect(res.diagnostics).toEqual([])
    expect(res.package!.params.gripHandClose).toMatchObject({ type: 'tag', dir: 'in', stType: 'BOOL', group: 'Comms' })
    expect(res.package!.params.gripHandHolding).toMatchObject({ type: 'tag', dir: 'out', stType: 'BOOL' })
    expect(behaviorFileName(source)).toBe('behavior.oips')
    expect(readJointPlcConfig(source)).toEqual({ 'grip:hand': { mode: 'grip', key: 'gripHand' } })
    expect(isReplaceableBehavior(source)).toBe(true)
  })

  it('closes the gripper while the tag is TRUE and reports what the host says it holds', () => {
    const source = jointPlcBehavior('Drill', config, [], [hand])
    const h = testPart(source, JSON.stringify({ gripHandClose: 'Grip', gripHandHolding: 'Holding' }))
    const tick = (grip: boolean, holding: boolean) =>
      stepSnapshot(h, { simTime: 0, tags: { Grip: grip }, grips: { hand: holding } }, 1 / 60)
    expect(tick(false, false)).toMatchObject({ grips: { hand: false }, tags: { Holding: false } })
    expect(tick(true, false)).toMatchObject({ grips: { hand: true }, tags: { Holding: false } })
    expect(tick(true, true)).toMatchObject({ grips: { hand: true }, tags: { Holding: true } })
    expect(tick(false, false)).toMatchObject({ grips: { hand: false }, tags: { Holding: false } })
  })

  it('stays open with no tag wired', () => {
    const h = testPart(jointPlcBehavior('Drill', config, [], [hand]), JSON.stringify({}))
    expect(stepSnapshot(h, { simTime: 0, tags: {} }, 1 / 60).grips).toEqual({ hand: false })
  })

  it('goes with a joint of the same name as its node, each under its own keys', () => {
    const jaw: RigJoint = { name: 'hand', link: 'hand', type: 'prismatic', axis: [1, 0, 0], min: 0, max: 0.02 }
    const both = { hand: { mode: 'twoPositions' as const, time: 1 }, ...config }
    const source = jointPlcBehavior('Drill', both, [jaw], [hand])
    const res = validatePart(withHand([jaw]), source)
    expect(res.diagnostics).toEqual([])
    expect(Object.keys(res.package!.params)).toEqual(expect.arrayContaining(['handToB', 'gripHandClose']))
    // two things driven: each label says whose it is
    expect(jointPlcKeys(readJointPlcConfig(source)!)['grip:hand']!.close).toBe('gripHandClose')
  })

  it('drops a grip area whose node is gone, has no grip area any more, or is repeated', () => {
    expect(readJointPlcConfig(jointPlcBehavior('Drill', config, [], []))).toBeNull()
    expect(readJointPlcConfig(jointPlcBehavior('Drill', config, [], [{ ...hand, grip: undefined }]))).toBeNull()
    expect(canGripTag(hand)).toBe(true)
    expect(canGripTag({ ...hand, array: { count: 3, step: [0.1, 0, 0] } } as unknown as RigLink)).toBe(false)
  })
})

describe('jointPlcControl: Dispense tag (a magazine node)', () => {
  const key = magazineConfigKey('magazine')
  const keys = jointPlcKeys({ [key]: { mode: 'magazine', capacity: 6 } })[key]!
  const mag: RigLink = {
    name: 'magazine',
    parent: 'body',
    shape: { kind: 'frame' },
    offset: [0, 0, 0],
    grip: { zone: { size: [0.06, 0.06, 0.06] } },
    array: { count: keys.capacity, step: [0, 0.1, 0], posable: true },
    magazine: { part: 'oip.box', partParam: keys.product, out: 'xPlus', travel: 0.12 },
  }
  const withMag = (): PackageManifest => {
    const m = manifest([])
    return { ...m, geometry: { ...m.geometry!, links: [...(m.geometry as { links: RigLink[] }).links, mag] } } as PackageManifest
  }
  const config = { [key]: { mode: 'magazine' as const, capacity: 6 } }

  it('offers it only on a magazine node, and writes a script that builds with the capacity, the product and the tags', () => {
    expect(canMagazineTag(mag)).toBe(true)
    expect(canMagazineTag({ ...mag, magazine: undefined })).toBe(false)
    const source = jointPlcBehavior('Drill', config, [], withMag().geometry!.kind === 'rig' ? (withMag().geometry as { links: RigLink[] }).links : [])
    const res = validatePart(withMag(), source)
    expect(res.ok, JSON.stringify(res)).toBe(true)
    expect(res.package!.params[keys.capacity]).toMatchObject({ type: 'number', default: 6, min: 1 })
    expect(res.package!.params[keys.product]).toMatchObject({ type: 'string', product: true, default: 'oip.box' })
    expect(res.package!.params[keys.dispense]).toMatchObject({ type: 'tag', dir: 'in', stType: 'BOOL' })
    expect(res.package!.params[keys.count]).toMatchObject({ type: 'tag', dir: 'out', stType: 'INT' })
    expect(magazineTagOf(readJointPlcConfig(source), 'magazine')).toMatchObject({ mode: 'magazine', capacity: 6 })
    // a magazine that is gone leaves the script
    expect(readJointPlcConfig(jointPlcBehavior('Drill', config, [], []))).toBeNull()
  })
})

describe('jointPlcControl: Position', () => {
  const turn = 2 * Math.PI
  // 60 rpm, up to speed in 0.1 s
  const table: RigJoint = { name: 'Table-joint', link: 'Bit', type: 'revolute', axis: [0, 1, 0], min: 0, max: turn, servo: { maxVelocity: turn, maxAccel: turn * 10, modulo: turn } }
  const config = { 'Table-joint': { mode: 'position' as const } }

  it('writes a script that builds, with a target, an actual and an in-position tag, and the servo declared', () => {
    const source = jointPlcBehavior('Drill', config, [table])
    const res = validatePart(manifest([table]), source)
    expect(res.diagnostics).toEqual([])
    const params = res.package!.params
    expect(params.tableJointTarget).toMatchObject({ type: 'tag', dir: 'in', stType: 'REAL', label: 'Target (deg)', group: 'Comms' })
    expect(params.tableJointSpeed).toMatchObject({ type: 'tag', dir: 'in', stType: 'REAL', label: 'Speed (rpm)', setpointFor: 'tableJointRpm' })
    expect(params.tableJointRpm).toMatchObject({ type: 'number', default: 60, max: 60 })
    expect(params.tableJointActual).toMatchObject({ type: 'tag', dir: 'out', stType: 'REAL', label: 'Actual (deg)' })
    expect(params.tableJointInPosition).toMatchObject({ type: 'tag', dir: 'out', stType: 'BOOL' })
    expect(source).toContain('servoDrive { servo: "Table-joint"')
    expect(readJointPlcConfig(source)).toEqual({ 'Table-joint': { mode: 'position', key: 'tableJoint' } })
  })

  it('stays when the joint stops spinning, moved by the script then, and builds beside Spin and Two positions', () => {
    const stopped = jointPlcBehavior('Drill', config, [{ ...table, servo: undefined }])
    expect(readJointPlcConfig(stopped)).toEqual({ 'Table-joint': { mode: 'position', key: 'tableJoint' } })
    expect(stopped).toContain('positionDrive { joint: "Table-joint"')
    expect(validatePart(manifest([{ ...table, servo: undefined }]), stopped).diagnostics).toEqual([])
    const spindle: RigJoint = { ...table, name: 'Bit-joint', link: 'Motors' }
    const joints = [feed, spindle, table]
    const source = jointPlcBehavior('Drill', { feed: { mode: 'twoPositions', time: 1 }, 'Bit-joint': { mode: 'spin' }, ...config }, joints)
    const res = validatePart(manifest(joints), source)
    expect(res.diagnostics).toEqual([])
    expect(source).toContain('servoDrive { servo: "Bit-joint"')
    expect(source).toContain('servoDrive { servo: "Table-joint"')
    expect(Object.keys(res.package!.params)).toEqual(expect.arrayContaining(['feedToB', 'bitJointRun', 'tableJointTarget']))
  })

  it('turns to the target the shortest way round, reports the angle, and is in position only once still there', () => {
    const source = jointPlcBehavior('Drill', config, [table])
    const h = testPart(source, JSON.stringify({ tableJointTarget: 'Target', tableJointActual: 'Actual', tableJointInPosition: 'InPos' }), JSON.stringify([table]))
    let i = 0
    const tick = (target: number) =>
      stepSnapshot(h, { simTime: i++ / 60, tags: { Target: target } }, 1 / 60)
    let out = tick(90)
    expect(out.tags.InPos).toBe(false)
    // a quarter turn at 60 rpm takes 0.25 s plus the ramp: under way after 0.1 s, there after 1 s
    for (let n = 0; n < 6; n++) out = tick(90)
    expect(out.tags.InPos).toBe(false)
    expect(out.tags.Actual as number).toBeGreaterThan(0)
    expect(out.tags.Actual as number).toBeLessThan(90)
    for (let n = 0; n < 60; n++) out = tick(90)
    expect(out.joints['Table-joint']).toBeCloseTo(turn / 4, 4)
    expect(out.tags.Actual as number).toBeCloseTo(90, 2)
    expect(out.tags.InPos).toBe(true)
    // 90 to 350 is 100 degrees backwards through 0, not 260 forwards
    out = tick(350)
    expect(out.tags.InPos).toBe(false)
    for (let n = 0; n < 6; n++) out = tick(350)
    const a = out.tags.Actual as number
    expect(a < 90 || a > 350).toBe(true)
    for (let n = 0; n < 60; n++) out = tick(350)
    expect(out.tags.Actual as number).toBeCloseTo(350, 2)
    expect(out.tags.InPos).toBe(true)
  })

  it('turns at the copy\'s speed, at the PLC\'s speed when one is wired, and not at a speed of 0', () => {
    const source = jointPlcBehavior('Drill', config, [table])
    // the angle after 0.5 s on the way to 180 degrees
    const after = (params: Record<string, unknown>, speed: (i: number) => number): number => {
      const h = testPart(source, JSON.stringify({ tableJointTarget: 'Target', tableJointActual: 'Actual', tableJointRpm: 60, ...params }), JSON.stringify([table]))
      let out = { tags: {} as Record<string, unknown> }
      for (let i = 0; i < 30; i++) out = stepSnapshot(h, { simTime: i / 60, tags: { Target: 180, Speed: speed(i) } }, 1 / 60)
      return out.tags.Actual as number
    }
    const full = after({}, () => 0)
    const slowCopy = after({ tableJointRpm: 30 }, () => 0)
    const slowPlc = after({ tableJointSpeed: 'Speed' }, () => 30)
    expect(full).toBeGreaterThan(150)
    expect(slowCopy).toBeGreaterThan(70)
    expect(slowCopy).toBeLessThan(90)
    expect(slowPlc).toBeCloseTo(slowCopy, 6)
    // past the joint's own speed is held to it
    expect(after({ tableJointSpeed: 'Speed' }, () => 600)).toBeCloseTo(full, 6)
    expect(after({ tableJointSpeed: 'Speed' }, () => 0)).toBe(0)
    // a speed that drops during the move takes effect in it
    const slowed = after({ tableJointSpeed: 'Speed' }, (i) => (i < 10 ? 60 : 30))
    expect(slowed).toBeLessThan(full)
    expect(slowed).toBeGreaterThan(slowCopy)
  })

  it('stays still with no target tag wired', () => {
    const source = jointPlcBehavior('Drill', config, [table])
    const h = testPart(source, JSON.stringify({ tableJointInPosition: 'InPos' }), JSON.stringify([table]))
    let out = { joints: {} as Record<string, number>, tags: {} as Record<string, unknown> }
    for (let n = 0; n < 10; n++) out = stepSnapshot(h, { simTime: n / 60, tags: {} }, 1 / 60)
    expect(out.joints['Table-joint']).toBe(0)
    expect(out.tags.InPos).toBe(false)
  })

  it('is not in position at a new target it has not turned to, a speed of 0 holding it', () => {
    const source = jointPlcBehavior('Drill', config, [table])
    const h = testPart(source, JSON.stringify({ tableJointTarget: 'Target', tableJointSpeed: 'Speed', tableJointActual: 'Actual', tableJointInPosition: 'InPos' }), JSON.stringify([table]))
    let i = 0
    const tick = (target: number, speed: number) => stepSnapshot(h, { simTime: i++ / 60, tags: { Target: target, Speed: speed } }, 1 / 60)
    let out = tick(90, 60)
    for (let n = 0; n < 60; n++) out = tick(90, 60)
    expect(out.tags.InPos).toBe(true)
    // the joint stands still at 90, and 180 is asked for
    for (let n = 0; n < 10; n++) out = tick(180, 0)
    expect(out.tags.Actual as number).toBeCloseTo(90, 2)
    expect(out.tags.InPos).toBe(false)
    // the speed comes back: it turns there
    for (let n = 0; n < 90; n++) out = tick(180, 60)
    expect(out.tags.Actual as number).toBeCloseTo(180, 2)
    expect(out.tags.InPos).toBe(true)
  })
})

describe('jointPlcControl: Position on a joint with limits', () => {
  const config = { feed: { mode: 'position' as const, time: 0.5 } }

  it('writes a script that builds, in metres for a sliding joint and degrees for a turning one', () => {
    const source = jointPlcBehavior('Drill', config, [feed])
    const res = validatePart(manifest([feed]), source)
    expect(res.diagnostics).toEqual([])
    const params = res.package!.params
    expect(params.feedTarget).toMatchObject({ type: 'tag', dir: 'in', stType: 'REAL', label: 'Target (m)', group: 'Comms' })
    expect(params.feedSpeed).toMatchObject({ type: 'tag', dir: 'in', stType: 'REAL', label: 'Speed (m/s)' })
    expect(params.feedActual).toMatchObject({ type: 'tag', dir: 'out', stType: 'REAL', label: 'Actual (m)' })
    expect(params.feedInPosition).toMatchObject({ type: 'tag', dir: 'out', stType: 'BOOL' })
    expect(params.feedTime).toMatchObject({ type: 'number', default: 0.5, label: 'Travel time (s)' })
    expect(source).toContain('positionDrive { joint: "feed"')
    expect(source).not.toContain('servoDrive')
    expect(readJointPlcConfig(source)).toEqual({ feed: { mode: 'position', time: 0.5, key: 'feed' } })
    const turning = validatePart(manifest([arm]), jointPlcBehavior('Drill', { 'Motors-joint': { mode: 'position', time: 1 } }, [arm]))
    expect(turning.diagnostics).toEqual([])
    expect(turning.package!.params.motorsJointTarget).toMatchObject({ label: 'Target (deg)' })
  })

  it('builds beside Two positions and a servo sent to an angle, and stays when the joint starts to spin', () => {
    const joints = [feed, arm, spin]
    const source = jointPlcBehavior('Drill', { ...config, 'Motors-joint': { mode: 'twoPositions', time: 1 }, bit: { mode: 'position' } }, joints)
    expect(validatePart(manifest(joints), source).diagnostics).toEqual([])
    for (const joint of ['feed', 'Motors-joint']) expect(source).toContain(`positionDrive { joint: "${joint}"`)
    expect(source).toContain('servoDrive { servo: "bit"')
    const spun = jointPlcBehavior('Drill', { 'Motors-joint': { mode: 'position', time: 1 } }, [{ ...arm, min: 0, max: 2 * Math.PI, servo: spin.servo }])
    expect(spun).toContain('servoDrive { servo: "Motors-joint"')
    expect(jointPlcBehavior('Drill', config, [{ ...feed, maxParam: { param: 'stroke' } }])).not.toContain('oip-panel')
  })

  const run = (params: Record<string, unknown>) => {
    const h = testPart(jointPlcBehavior('Drill', config, [feed]), JSON.stringify({ feedTarget: 'Target', feedActual: 'Actual', feedInPosition: 'InPos', feedTime: 0.5, ...params }))
    const tick = (tags: BehaviorInput['tags']) => stepSnapshot(h, { simTime: 0, tags }, 1 / 60)
    return tick
  }

  it('moves to the target at the speed the travel time gives, reports where it is, and comes back', () => {
    const tick = run({})
    // 0.05 m in 0.5 s: 0.02 m takes 12 ticks
    let out = tick({ Target: 0.02 })
    expect(out.tags.InPos).toBe(false)
    for (let i = 0; i < 5; i++) out = tick({ Target: 0.02 })
    expect(out.joints.feed).toBeCloseTo(0.01, 6)
    expect(out.tags.Actual as number).toBeCloseTo(0.01, 6)
    expect(out.tags.InPos).toBe(false)
    for (let i = 0; i < 6; i++) out = tick({ Target: 0.02 })
    expect(out.joints.feed).toBeCloseTo(0.02, 9)
    expect(out.tags.InPos).toBe(true)
    for (let i = 0; i < 6; i++) out = tick({ Target: 0.01 })
    expect(out.joints.feed).toBeCloseTo(0.01, 9)
    expect(out.tags.InPos).toBe(true)
  })

  it('holds a target outside the limits at the limit, and is not in position there', () => {
    const tick = run({})
    let out = tick({ Target: 1 })
    for (let i = 0; i < 40; i++) out = tick({ Target: 1 })
    expect(out.joints.feed).toBeCloseTo(0.05, 9)
    expect(out.tags.InPos).toBe(false)
  })

  it('is in position at a limit the PLC sends as a REAL, which is a little past it', () => {
    // A 32-bit REAL holds 0.2 as 0.2000000030, which is past a limit of 0.2. (It holds 0.05 as 0.0500000007, too
    // close to tell, so this joint goes to 0.2.)
    const h = testPart(jointPlcBehavior('Drill', config, [{ ...feed, max: 0.2 }]), JSON.stringify({ feedTarget: 'Target', feedActual: 'Actual', feedInPosition: 'InPos', feedTime: 0.5 }))
    const tick = (tags: BehaviorInput['tags']) => stepSnapshot(h, { simTime: 0, tags }, 1 / 60)
    const max = Math.fround(0.2)
    expect(max - 0.2).toBeGreaterThan(1e-9)
    let out = tick({ Target: max })
    for (let i = 0; i < 40; i++) out = tick({ Target: max })
    expect(out.joints.feed).toBeCloseTo(0.2, 9)
    expect(out.tags.InPos).toBe(true)
    // a target that is really outside the limit is still not reached
    for (let i = 0; i < 5; i++) out = tick({ Target: 0.201 })
    expect(out.joints.feed).toBeCloseTo(0.2, 9)
    expect(out.tags.InPos).toBe(false)
  })

  it('moves at the PLC\'s speed when a speed tag is wired, and stays still with no target', () => {
    const tick = run({ feedSpeed: 'Speed' })
    let out = tick({ Target: 0.05, Speed: 0.01 })
    for (let i = 0; i < 59; i++) out = tick({ Target: 0.05, Speed: 0.01 })
    expect(out.joints.feed).toBeCloseTo(0.01, 6)
    out = tick({ Target: 0.05, Speed: 0 })
    expect(out.joints.feed).toBeCloseTo(0.01, 6)
    const idle = run({ feedTarget: '' })
    out = idle({})
    expect(out.joints.feed).toBe(0)
    expect(out.tags.InPos).toBe(false)
  })

  it('takes degrees for a turning joint', () => {
    const h = testPart(jointPlcBehavior('Drill', { 'Motors-joint': { mode: 'position', time: 1 } }, [arm]), JSON.stringify({ motorsJointTarget: 'Target', motorsJointActual: 'Actual', motorsJointInPosition: 'InPos', motorsJointTime: 1 }))
    let out = { joints: {} as Record<string, number>, tags: {} as Record<string, unknown> }
    for (let i = 0; i < 60; i++) out = stepSnapshot(h, { simTime: 0, tags: { Target: 45 } }, 1 / 60)
    expect(out.joints['Motors-joint']).toBeCloseTo(Math.PI / 4, 9)
    expect(out.tags.Actual as number).toBeCloseTo(45, 6)
    expect(out.tags.InPos).toBe(true)
  })
})
