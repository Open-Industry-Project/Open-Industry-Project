import { afterEach, describe, expect, it } from 'vitest'
import type { PartPackage, RigJoint } from '../../core/parts/partPackage'
import { registerPackage, unregisterPackage } from '../../core/parts/partRegistry'
import { buildPackage, manifestOfPackage } from '../../sim/buildPackage'
import { validatePart } from '../../sim/validatePart'
import { gripConfigKey, isHandEditedPanelScript, isReplaceableBehavior, jointPlcBehavior, magazineConfigKey, readJointPlcConfig } from '../jointPlcControl'
import { renameRigLink } from '../../core/parts/partPackage'
import { getPackage } from '../../core/parts/partRegistry'
import { addGripArea, addMagazine, addNewPart, deleteRigNode, editRigLink, removeMagazine, renameRigNode, saveAsNewPart, selectedGripArea, setGripPlcControl, setMagazinePlcControl, setRigJoint, type AuthoringDeps } from './partAuthoring'
import { setNextIdSuffix } from '../../core/scene/scene'
import { clearPackages } from '../../core/parts/partRegistry'

const ID = 'test.joint-fields'
const turn = 2 * Math.PI

// a part whose joints carry the fields the Joint section does not edit
function register(...joints: RigJoint[]): void {
  registerWith("definePart({ params: { angleDeg: { type: 'number', default: 0 } }, step(ctx) {} })", ...joints)
}

function registerWith(behavior: string, ...joints: RigJoint[]): void {
  const pkg = buildPackage(
    {
      id: ID,
      name: 'Joint fields',
      geometry: {
        kind: 'rig',
        links: [
          { name: 'body', shape: { kind: 'box', size: [0.2, 0.2, 0.2] }, offset: [0, 0, 0] },
          { name: 'arm', parent: 'body', shape: { kind: 'box', size: [0.1, 0.1, 0.1] }, offset: [0, 0, 0] },
          { name: 'hand', parent: 'arm', shape: { kind: 'box', size: [0.05, 0.05, 0.05] }, offset: [0, 0, 0] },
        ],
        joints,
      },
    },
    behavior,
  )
  registerPackage(pkg)
}

// the package setRigJoint commits, with a store that only records it
function edit(joint: Parameters<typeof setRigJoint>[3], link = 'arm'): PartPackage {
  let committed: PartPackage | undefined
  const ec = { store: { commitPackage: (_label: string, pkg: PartPackage) => void (committed = pkg) } } as unknown as AuthoringDeps
  setRigJoint(ec, ID, link, joint)
  return committed!
}

describe('setRigJoint', () => {
  afterEach(() => void unregisterPackage(ID))

  it('keeps the servo of a joint when the panel edits its axis', () => {
    const servo = { maxVelocity: turn, maxAccel: 2 * turn, modulo: turn }
    register({ name: 'spindle', link: 'arm', type: 'revolute', axis: [0, 1, 0], min: 0, max: turn, servo })
    const pkg = edit({ type: 'revolute', axis: [1, 0, 0], min: 0, max: turn })
    expect(pkg.geometry.kind === 'rig' && pkg.geometry.joints[0]).toEqual({ name: 'spindle', link: 'arm', type: 'revolute', axis: [1, 0, 0], min: 0, max: turn, servo })
  })

  it('keeps a cosmetic flag through a limit edit', () => {
    register({ name: 'flap', link: 'arm', type: 'revolute', axis: [0, 1, 0], min: -1, max: 1, cosmetic: true })
    const pkg = edit({ type: 'revolute', axis: [0, 1, 0], min: -0.5, max: 0.5 })
    expect(pkg.geometry.kind === 'rig' && pkg.geometry.joints[0]).toMatchObject({ name: 'flap', min: -0.5, max: 0.5, cosmetic: true })
  })

  it('clears the fields in the old unit when a joint changes type', () => {
    register({
      name: 'spindle', link: 'arm', type: 'revolute', axis: [0, 1, 0], min: 0, max: turn, cosmetic: false,
      servo: { maxVelocity: turn, maxAccel: 2 * turn, modulo: turn },
      rest: { param: 'angleDeg', scale: Math.PI / 180 },
      maxParam: { param: 'angleDeg', scale: Math.PI / 180 },
    })
    const pkg = edit({ type: 'prismatic', axis: [0, 1, 0], min: 0, max: 0.1 })
    expect(pkg.geometry.kind === 'rig' && pkg.geometry.joints[0]).toEqual({ name: 'spindle', link: 'arm', type: 'prismatic', axis: [0, 1, 0], min: 0, max: 0.1, cosmetic: false })
  })

  it('stops the wrap when the limits no longer cover a turn', () => {
    register({ name: 'spindle', link: 'arm', type: 'revolute', axis: [0, 1, 0], min: 0, max: turn, servo: { maxVelocity: turn, maxAccel: 2 * turn, modulo: turn } })
    const pkg = edit({ type: 'revolute', axis: [0, 1, 0], min: 0, max: Math.PI })
    const joint = pkg.geometry.kind === 'rig' ? pkg.geometry.joints[0] : undefined
    expect(joint?.servo).toEqual({ maxVelocity: turn, maxAccel: 2 * turn })
  })

  it('keeps an edited joint in its place', () => {
    register(
      { name: 'shoulder', link: 'arm', type: 'revolute', axis: [0, 1, 0], min: -1, max: 1 },
      { name: 'wrist', link: 'hand', type: 'revolute', axis: [0, 1, 0], min: -1, max: 1 },
    )
    const pkg = edit({ type: 'revolute', axis: [0, 1, 0], min: -0.5, max: 0.5 })
    expect(pkg.geometry.kind === 'rig' && pkg.geometry.joints.map((j) => j.name)).toEqual(['shoulder', 'wrist'])
  })

  it('takes a servo the panel sets (Spins endlessly), and clears it on null', () => {
    register({ name: 'spindle', link: 'arm', type: 'revolute', axis: [0, 1, 0], min: -1, max: 1 })
    const servo = { maxVelocity: turn, maxAccel: 2 * turn, modulo: turn }
    const on = edit({ type: 'revolute', axis: [0, 1, 0], min: 0, max: turn, servo })
    expect(on.geometry.kind === 'rig' && on.geometry.joints[0]!.servo).toEqual(servo)
    register({ name: 'spindle', link: 'arm', type: 'revolute', axis: [0, 1, 0], min: 0, max: turn, servo })
    const off = edit({ type: 'revolute', axis: [0, 1, 0], min: -1, max: 1, servo: null })
    expect(off.geometry.kind === 'rig' && off.geometry.joints[0]!.servo).toBeUndefined()
  })
})

describe('deleteRigNode', () => {
  afterEach(() => void unregisterPackage(ID))

  it('writes the PLC control script again without a joint whose node is deleted, so the part still builds', () => {
    const shoulder: RigJoint = { name: 'shoulder', link: 'arm', type: 'revolute', axis: [0, 1, 0], min: -1, max: 1 }
    const wrist: RigJoint = { name: 'wrist', link: 'hand', type: 'revolute', axis: [0, 1, 0], min: -1, max: 1 }
    const config = { shoulder: { mode: 'twoPositions' as const, time: 1 }, wrist: { mode: 'twoPositions' as const, time: 1 } }
    registerWith(jointPlcBehavior('Joint fields', config, [shoulder, wrist]), shoulder, wrist)
    let committed: PartPackage | undefined
    const ec = {
      store: { commitPackage: (_label: string, pkg: PartPackage) => void (committed = pkg), getState: () => ({ focusedPartId: null }) },
    } as unknown as AuthoringDeps
    deleteRigNode(ec, ID, 'hand')
    expect(Object.keys(readJointPlcConfig(committed!.behavior)!)).toEqual(['shoulder'])
    expect(validatePart(manifestOfPackage(committed!), committed!.behavior).diagnostics).toEqual([])
  })
})

describe('a grip area', () => {
  afterEach(() => void unregisterPackage(ID))

  // a store that registers what is committed, as the editor's does, and records the node selected
  const deps = (): { ec: AuthoringDeps; selected: () => string | null } => {
    let selected: string | null = null
    const ec = {
      store: {
        commitPackage: (_label: string, pkg: PartPackage) => void registerPackage(pkg),
        getState: () => ({ focusedPartId: 'p1', selectedRigNode: selected ? { partId: 'p1', linkName: selected } : null, scene: { parts: [{ id: 'p1', type: 'part', packageId: ID, params: {} }] } }),
        selectRigNode: (_part: string, link: string) => void (selected = link),
      },
    } as unknown as AuthoringDeps
    return { ec, selected: () => selected }
  }
  const link = (name: string) => {
    const g = getPackage(ID)!.geometry
    return g.kind === 'rig' ? g.links.find((l) => l.name === name) : undefined
  }

  it('is added as a frame node under the chosen node, with a box, and selected', () => {
    register()
    const { ec, selected } = deps()
    addGripArea(ec, ID, 'hand')
    expect(link('grip')).toMatchObject({ parent: 'hand', shape: { kind: 'frame' }, offset: [0, 0, 0], grip: { zone: { size: [0.1, 0.1, 0.1] } } })
    expect(selected()).toBe('grip')
    addGripArea(ec, ID, 'arm')
    expect(link('grip-2')?.parent).toBe('arm')
    expect(validatePart(manifestOfPackage(getPackage(ID)!), getPackage(ID)!.behavior).diagnostics).toEqual([])
  })

  it('is what the view is given to draw for the selected node: the box, or the sphere past the node\'s own shape', () => {
    register()
    const { ec } = deps()
    addGripArea(ec, ID, 'hand')
    editRigLink(ec, ID, 'grip', { grip: { zone: { size: [0.2, 0.1, 0.4], offset: [0, -0.05, 0] } } })
    const state = (ec.store as unknown as { getState: () => Parameters<typeof selectedGripArea>[0] }).getState
    expect(selectedGripArea(state())).toEqual({ partId: 'p1', linkName: 'grip', box: { half: [0.1, 0.05, 0.2], offset: [0, -0.05, 0] } })
    // a sphere on a node that draws a 0.05 m box: its reach starts at the box's half extent
    editRigLink(ec, ID, 'hand', { grip: { radius: 0.1 } })
    ec.store.selectRigNode('p1', 'hand')
    expect(selectedGripArea(state())).toEqual({ partId: 'p1', linkName: 'hand', radius: 0.125 })
    ec.store.selectRigNode('p1', 'arm')
    expect(selectedGripArea(state())).toBeNull()
    // a gripper made for a part: the part is drawn where it is held, when it is one the project has
    ec.store.selectRigNode('p1', 'grip')
    const zone = { size: [0.2, 0.1, 0.4] as [number, number, number] }
    editRigLink(ec, ID, 'grip', { grip: { zone, takes: { part: ID, at: [0, -0.02, 0], rotation: [0, Math.PI, 0] } } })
    const held = selectedGripArea(state())?.held
    expect(held).toMatchObject({ packageId: ID, at: [0, -0.02, 0] })
    expect(held!.quat[1]).toBeCloseTo(1, 9)
    editRigLink(ec, ID, 'grip', { grip: { zone, takes: { part: 'test.not-loaded' } } })
    expect(selectedGripArea(state())?.held).toBeUndefined()
  })

  it('takes Grip tag, keeps it under a new name when its node is renamed, and loses it with the area', () => {
    register()
    const { ec } = deps()
    addGripArea(ec, ID, 'hand')
    // the part has a script of its own: it is replaced only when that is confirmed
    expect(setGripPlcControl(ec, ID, 'grip', true, () => false)).toBe(false)
    expect(setGripPlcControl(ec, ID, 'grip', true, () => true)).toBe(true)
    expect(Object.keys(getPackage(ID)!.params)).toEqual(['gripGripClose', 'gripGripHolding'])
    let asked = 0
    expect(renameRigNode(ec, ID, 'grip', 'cup', () => (asked++, true))).toBe(true)
    expect(asked).toBe(0)
    // the same param keys, so the tag names on placed copies stay bound
    expect(readJointPlcConfig(getPackage(ID)!.behavior)).toEqual({ [gripConfigKey('cup')]: { mode: 'grip', key: 'gripGrip' } })
    expect(getPackage(ID)!.behavior).toContain('grippers: ["cup"]')
    expect(validatePart(manifestOfPackage(getPackage(ID)!), getPackage(ID)!.behavior).diagnostics).toEqual([])
    editRigLink(ec, ID, 'cup', { grip: null })
    expect(link('cup')?.grip).toBeUndefined()
    expect(readJointPlcConfig(getPackage(ID)!.behavior)).toBeNull()
    expect(validatePart(manifestOfPackage(getPackage(ID)!), getPackage(ID)!.behavior).diagnostics).toEqual([])
  })

  it('a magazine keeps Dispense tag under a new name when its node is renamed', () => {
    register()
    const { ec } = deps()
    addMagazine(ec, ID, 'hand', 'oip.box')
    expect(setMagazinePlcControl(ec, ID, 'magazine', 4, () => true)).toBe(true)
    const keys = Object.keys(getPackage(ID)!.params)
    let asked = 0
    expect(renameRigNode(ec, ID, 'magazine', 'stack', () => (asked++, true))).toBe(true)
    expect(asked).toBe(0)
    // the script asks the new name for an item, under the same param keys, so placed copies stay bound
    expect(getPackage(ID)!.behavior).toContain('magazine(ctx, "stack",')
    expect(readJointPlcConfig(getPackage(ID)!.behavior)?.[magazineConfigKey('stack')]).toMatchObject({ mode: 'magazine', capacity: 4 })
    expect(Object.keys(getPackage(ID)!.params)).toEqual(keys)
    expect(link('stack')?.array?.count).toBe(keys.find((k) => k.endsWith('Capacity')))
    expect(validatePart(manifestOfPackage(getPackage(ID)!), getPackage(ID)!.behavior).diagnostics).toEqual([])
  })

  it('Dispense tag over a script of its own keeps that script, and None brings it back', () => {
    register()
    const { ec } = deps()
    const own = getPackage(ID)!.behavior
    addMagazine(ec, ID, 'hand', 'oip.box')
    expect(getPackage(ID)!.behavior).toBe(own)
    // it is the part's own script: replaced only when that is confirmed
    expect(setMagazinePlcControl(ec, ID, 'magazine', 4, () => false)).toBe(false)
    expect(setMagazinePlcControl(ec, ID, 'magazine', 4, () => true)).toBe(true)
    expect(getPackage(ID)!.behavior).toContain('magazine(ctx, "magazine",')
    expect(isReplaceableBehavior(getPackage(ID)!.behavior)).toBe(true)
    // an edit of the node writes the script again, and the kept script stays in it
    editRigLink(ec, ID, 'magazine', { offset: [0, 0.1, 0] })
    expect(setMagazinePlcControl(ec, ID, 'magazine', null)).toBe(true)
    expect(getPackage(ID)!.behavior).toBe(own)
    expect(link('magazine')?.array?.copies).toBe(4)
    expect(validatePart(manifestOfPackage(getPackage(ID)!), getPackage(ID)!.behavior).diagnostics).toEqual([])
  })

  it('a script the panel wrote and the author then edited is left alone, and a PLC control asks before it replaces it', () => {
    register()
    const { ec } = deps()
    addMagazine(ec, ID, 'hand', 'oip.box')
    setMagazinePlcControl(ec, ID, 'magazine', 4, () => true)
    const written = getPackage(ID)!
    expect(isHandEditedPanelScript(written.behavior)).toBe(false)
    const mine = written.behavior.replace('    const p = ctx.params', "    const p = ctx.params\n    ctx.report('mine', 1)")
    expect(mine).not.toBe(written.behavior)
    registerPackage({ ...written, behavior: mine })
    expect(isHandEditedPanelScript(mine)).toBe(true)
    // edits of the node, a rename the author does not want written into the script, and Remove magazine keep it
    editRigLink(ec, ID, 'magazine', { offset: [0, 0.1, 0] })
    expect(getPackage(ID)!.behavior).toBe(mine)
    expect(renameRigNode(ec, ID, 'magazine', 'stack', () => false)).toBe(true)
    expect(getPackage(ID)!.behavior).toBe(mine)
    let asked = 0
    expect(setMagazinePlcControl(ec, ID, 'stack', null, () => (asked++, false))).toBe(false)
    expect(asked).toBe(1)
    removeMagazine(ec, ID, 'stack')
    expect(getPackage(ID)!.behavior).toBe(mine)
    expect(link('stack')).toBeUndefined()
  })

  it('a renamed zone node stays the outlet and the intake of the magazine that names it', () => {
    const frame = { shape: { kind: 'frame' as const }, offset: [0, 0, 0] as [number, number, number] }
    const geometry = {
      kind: 'rig' as const,
      joints: [],
      links: [
        { name: 'outlet', ...frame, zone: { size: [0.1, 0.1, 0.1] as [number, number, number] } },
        { name: 'mag', ...frame, grip: { zone: { size: [0.1, 0.1, 0.1] as [number, number, number] } }, array: { copies: 2, step: [0, 0.1, 0] as [number, number, number], posable: true }, magazine: { part: 'oip.box', travel: 0.1, outlet: 'outlet', intake: 'outlet' } },
      ],
    }
    const next = renameRigLink(geometry, 'outlet', 'exit')
    expect(next?.links.find((l) => l.name === 'mag')?.magazine).toMatchObject({ outlet: 'exit', intake: 'exit' })
  })

  it('a removed magazine takes everything under it, and the joints that drive it, with it', () => {
    register()
    const { ec } = deps()
    addMagazine(ec, ID, 'hand', 'oip.box')
    const pkg = getPackage(ID)!
    if (pkg.geometry.kind !== 'rig') throw new Error('not a rig')
    const frame = { shape: { kind: 'frame' as const }, offset: [0, 0, 0] as [number, number, number] }
    registerPackage({
      ...pkg,
      geometry: {
        ...pkg.geometry,
        links: [...pkg.geometry.links, { name: 'guide', parent: 'magazine', ...frame }, { name: 'stop', parent: 'guide', ...frame }],
        joints: [{ name: 'stop', link: 'stop', type: 'prismatic', axis: [1, 0, 0], min: 0, max: 0.1 }],
      },
    })
    removeMagazine(ec, ID, 'magazine')
    const g = getPackage(ID)!.geometry
    if (g.kind !== 'rig') throw new Error('not a rig')
    expect(g.links.map((l) => l.name)).toEqual(['body', 'arm', 'hand'])
    expect(g.joints).toEqual([])
    expect(validatePart(manifestOfPackage(getPackage(ID)!), getPackage(ID)!.behavior).diagnostics).toEqual([])
  })

  it('goes out of the script with its node when the node is deleted', () => {
    register()
    const { ec } = deps()
    addGripArea(ec, ID, 'hand')
    setGripPlcControl(ec, ID, 'grip', true, () => true)
    deleteRigNode(ec, ID, 'grip')
    expect(readJointPlcConfig(getPackage(ID)!.behavior)).toBeNull()
    expect(validatePart(manifestOfPackage(getPackage(ID)!), getPackage(ID)!.behavior).diagnostics).toEqual([])
  })
})

// A room keeps one part per id. Two editors making a part at once, or one offline, start from the same project.
describe('the id of a new part in a room', () => {
  afterEach(() => {
    setNextIdSuffix('')
    clearPackages()
  })
  const deps = (): AuthoringDeps => {
    const parts: PartPackage[] = []
    return { readOnly: false, store: { getState: () => ({ userPackages: parts, bundledPackages: [] }), addUserPackage: (p: PartPackage) => void parts.push(p) } } as unknown as AuthoringDeps
  }
  const made = (suffix: string, make: (ec: AuthoringDeps) => string | null, ec = deps()): string | null => {
    setNextIdSuffix(suffix)
    try {
      return make(ec)
    } finally {
      setNextIdSuffix('')
    }
  }

  it('differs between two clients that make one from the same project', () => {
    const a = made('~a1', (ec) => addNewPart(ec.store))
    clearPackages()
    const b = made('~b2', (ec) => addNewPart(ec.store))
    expect(a).toBe('user.part-1-a1')
    expect(b).toBe('user.part-1-b2')
    expect(made('', (ec) => addNewPart(ec.store))).toBe('user.part-1')
  })

  it('carries the suffix once in a variant of a part made here', () => {
    const ec = deps()
    const first = made('~a1', (e) => addNewPart(e.store), ec)!
    expect(made('~a1', (e) => saveAsNewPart(e, first), ec)).toBe('user.part-1-2-a1')
  })
})

describe('the stock drawn on a selected part whose magazine makes its own', () => {
  const OTHER = 'test.other-product'
  afterEach(() => {
    unregisterPackage(ID)
    unregisterPackage(OTHER)
  })

  it('is the product the run will make: the one the copy picks, or the param default when it picks none', () => {
    register()
    registerPackage({ ...getPackage(ID)!, id: OTHER, name: 'Other product' })
    const base = getPackage(ID)!
    if (base.geometry.kind !== 'rig') throw new Error('rig expected')
    const mag = { name: 'mag', parent: 'hand', shape: { kind: 'frame' }, offset: [0, 0, 0], grip: { zone: { size: [0.1, 0.1, 0.1] } }, array: { copies: 3, step: [0, 0.1, 0], posable: true }, magazine: { part: 'test.not-loaded', partParam: 'product', travel: 0.1, startsFull: true } }
    registerPackage({
      ...base,
      params: { ...base.params, product: { type: 'string', product: true, default: OTHER } },
      geometry: { ...base.geometry, links: [...base.geometry.links, mag as unknown as (typeof base.geometry.links)[number]] },
    } as PartPackage)
    const state = (params: Record<string, unknown>, running = false) => ({ selectedRigNode: null, selectedIds: ['p1'], running, scene: { parts: [{ id: 'p1', type: 'part', packageId: ID, position: [0, 0, 0], rotationY: 0, params }] } }) as unknown as Parameters<typeof selectedGripArea>[0]
    // the copy sets no product: the run resolves the param default, and so does the preview
    const shown = selectedGripArea(state({}))
    expect(shown).toMatchObject({ partId: 'p1', linkName: 'mag', held: { packageId: OTHER } })
    expect(shown!.held!.copies).toHaveLength(2)
    expect(selectedGripArea(state({ product: ID }))?.held?.packageId).toBe(ID)
    // the amount the copy starts with, and nothing during a run, where the real items are there to see
    expect(selectedGripArea(state({ 'mag.stock': 1 }))?.held?.copies).toHaveLength(0)
    expect(selectedGripArea(state({}, true))?.held).toBeUndefined()
  })
})
