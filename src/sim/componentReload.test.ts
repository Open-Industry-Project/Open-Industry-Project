import { expect, it } from 'vitest'
import { manifestOfPackage, type PartPackage } from '../core/parts/partPackage'
import { behaviorOnlyChange } from '../core/parts/partReload'
import { SCENE_VERSION, type SceneJSON } from '../core/types'
import { buildPackage } from './buildPackage'
import initContacts from './contactModule'
import { SimulationEngine } from './engine'
import { accumulationScene } from './fixtures/oipConveyor'
import { pilot } from './fixtures/oipPilots'
import { shippedBehavior } from './shippedParts.node'

const contacts = await initContacts()

function scene(pkg: PartPackage): SceneJSON {
  return { version: SCENE_VERSION, packages: [pkg], parts: [
    { type: 'part', packageId: pkg.id, id: 'stop', position: [0, 0.75, 0], rotationY: 0, params: {} },
  ] }
}

function repaint(pkg: PartPackage): PartPackage {
  const source = pkg.behavior.replace('color (0.8, 0.33, 0.048) roughness 0.42', 'color (0.1, 0.4, 0.2) roughness 0.9 metalness 0')
  const painted = buildPackage(manifestOfPackage(pkg), source)
  expect(painted.geometry).not.toEqual(pkg.geometry)
  return painted
}

// A drawing that the script only names can supply walls. A draw block is visual.
const stop = shippedBehavior('blade-stop')
const block = /^ {2}draw \{.*?^ {2}\}$/ms.exec(stop)![0]
it.each([
  ['rebuilds', 'named drawing', 'reloadPackage', 'drawing bladeStop;'], ['rebuilds', 'named drawing', 'update', 'drawing bladeStop;'],
  ['keeps', 'draw block', 'reloadPackage', block], ['keeps', 'draw block', 'update', block],
] as const)('%s contacts when a %s is removed via %s', (result, _, type, drawing) => {
  const manifest = manifestOfPackage(pilot('blade-stop', 'sdk'))
  const pkg = buildPackage(manifest, stop.replace(block, drawing))
  const edit = buildPackage(manifest, stop.replace(block, ''))
  const run = new SimulationEngine(contacts, scene(pkg))
  try {
    run.step()
    const old = run.world['partGroups'].get('stop')!
    if (type === 'reloadPackage') run.input({ type, pkg: edit })
    else run.input({ type, scene: scene(edit), syncPackages: true })
    run.step()
    const changed = run.world['partGroups'].get('stop')!
    expect(changed.bodies.length).toBeGreaterThan(0)
    expect(changed.bodies[0] === old.bodies[0]).toBe(result === 'keeps')
  } finally { run.dispose() }
})

it.each(['reloadPackage', 'update'] as const)('keeps a moving blade and its manual latch through a finish edit via %s', type => {
  const pkg = pilot('blade-stop', 'oip')
  const painted = repaint(pkg)
  expect(behaviorOnlyChange(pkg, painted)).toBe(false) // the view needs the updated material
  const run = new SimulationEngine(contacts, scene(pkg), { hz: 60, recordInputs: true })
  const height = () => run.world.frame().joints!.stop!.raise!
  try {
    run.step()
    run.input({ type: 'usePart', partId: 'stop' })
    for (let i = 0; i < 4; i++) run.step()
    expect(height()).toBeCloseTo(0.04, 8)
    const group = run.world['partGroups'].get('stop')!
    const body = group.bodies[0]!
    expect(body).toBeDefined()
    if (type === 'reloadPackage') run.input({ type, pkg: painted })
    else run.input({ type, scene: scene(painted), syncPackages: true })
    run.step()
    expect(run.world['partGroups'].get('stop')).toBe(group)
    expect(group.bodies[0]).toBe(body)
    expect(group.rigs![0]!.pkg.geometry).toEqual(painted.geometry)
    expect(height()).toBeCloseTo(0.05, 8)
    run.input({ type: 'usePart', partId: 'stop' })
    run.step()
    expect(height()).toBeCloseTo(0.04, 8)
    if (type === 'reloadPackage') {
      const point = run.nativeCheckpoint(reason => { throw Error(JSON.stringify(reason)) })!
      try {
        const copy = point.restore()
        try {
          copy.step()
          expect(copy.world.frame().joints!.stop!.raise).toBeCloseTo(0.03, 8)
        } finally { copy.dispose() }
      } finally { point.dispose() }
    }
  } finally { run.dispose() }
})

it.each(['collision', 'JavaScript finish'])('rebuilds the blade on a %s change', edit => {
  const oip = pilot('blade-stop', 'oip')
  const pkg = edit === 'collision' ? oip : pilot('blade-stop', 'sdk')
  const next = edit === 'collision'
    ? buildPackage(manifestOfPackage(pkg), pkg.behavior.replace('throughDeck', 'visual'))
    : { ...pkg, geometry: repaint(oip).geometry }
  const run = new SimulationEngine(contacts, scene(pkg), { hz: 60 })
  try {
    run.step()
    const group = run.world['partGroups'].get('stop')!
    const count = group.bodies.length
    run.input({ type: 'reloadPackage', pkg: next })
    run.step()
    const rebuilt = run.world['partGroups'].get('stop')!
    expect(rebuilt).not.toBe(group)
    if (edit === 'collision') expect(rebuilt.bodies.length).toBe(count - 1)
  } finally { run.dispose() }
})

it('keeps distinct drive bindings and encoder state when one package edit changes several placements', () => {
  const line = accumulationScene('oip', 2)
  const pkg = line.packages![0]!
  const slow = line.parts[1]!
  if (slow.type !== 'part') throw Error('Missing second conveyor')
  slow.params = { ...slow.params, speed: 0.2 }
  const run = new SimulationEngine(contacts, line, { hz: 60 })
  const tags = () => run.world.behaviorTagWrites()
  try {
    for (let i = 0; i < 30; i++) run.step()
    const groups = line.parts.map(p => run.world['partGroups'].get(p.id))
    const first = Number(tags().Travel0), second = Number(tags().Travel1)
    expect(first).toBeGreaterThan(second)
    expect(second).toBeGreaterThan(0)

    const source = pkg.behavior.replace('write permit = ', 'write permit = speed > 0.3 && ')
      .replace('0.045, 0.16, 0.17', '0.15, 0.2, 0.25')
    const edit = buildPackage(manifestOfPackage(pkg), source)
    expect(behaviorOnlyChange(pkg, edit)).toBe(false)
    run.input({ type: 'reloadPackage', pkg: edit })
    run.step()
    expect(tags()).toMatchObject({ Permit0: true, Permit1: false })
    expect(tags().Travel0).toBeCloseTo(first + 0.5 / 60, 8)
    expect(tags().Travel1).toBeGreaterThanOrEqual(second)
    for (let i = 0; i < 10; i++) run.step()
    expect(tags()).toMatchObject({ Running0: true, Running1: false })
    line.parts.forEach((p, i) => expect(run.world['partGroups'].get(p.id)).toBe(groups[i]))
  } finally { run.dispose() }
})
