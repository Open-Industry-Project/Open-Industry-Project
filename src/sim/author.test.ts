import { expect, it } from 'vitest'
import { AuthorError, ProjectSession, type ProjectEdit } from '../core/api/author'
import type { PackageManifest } from '../core/parts/partPackage'
import { getPackage, registryRevision } from '../core/parts/partRegistry'
import { emptyProject } from '../core/project/project'
import { authorServices } from './author'
import initContacts from './contactModule'

await initContacts()

const manifest: PackageManifest = {
  id: 'test.device', name: 'Device',
  geometry: { kind: 'rig', links: [
    { name: 'base', shape: { kind: 'box', size: [1, 0.1, 1] }, offset: [0, 0, 0] },
  ], joints: [] },
}
const behavior = `oip Device {
  input run: bool = "Run";
  output eye: bool = "Eye";
  param enabled: bool = true;
  write eye = run && enabled;
}`
const define: ProjectEdit = { op: 'define', manifest, behavior }
const add: ProjectEdit = { op: 'add', id: 'one', packageId: manifest.id }
const program: ProjectEdit = { op: 'program', source: 'VAR Eye : BOOL; Run : BOOL; END_VAR Run := NOT Eye;' }
const session = (data?: unknown) => new ProjectSession(data, authorServices())

it('compiles a definition, wires the PLC, and round trips the complete draft', () => {
  const project = session()
  const id = project.begin()
  const [report] = project.edit(id, [define, add, program, { op: 'assignIo' }])
  expect(report?.assigned).toContainEqual({ name: 'Eye', address: '%IX0.0', parts: 1 })
  expect(report?.assigned).toContainEqual({ name: 'Run', address: '%QX0.0', parts: 1 })
  expect(project.read(id).scene.parts[0]!.params).toMatchObject({ eye: '%IX0.0', run: '%QX0.0' })
  expect(project.read(id).stProgram).toContain('Eye AT %IX0.0')
  expect(project.read().scene.parts).toHaveLength(0)
  expect(project.validate(id)).toEqual([])
  const snapshot = project.read(id)
  expect(project.commit(id)).toBe(1)
  expect(project.read()).toBe(snapshot)
  const copy = session(JSON.parse(project.save()))
  expect(copy.read()).toEqual(project.read())
  expect(copy.validate()).toEqual([])
  expect(() => project.read(id)).toThrow(/Unknown draft/)
})

it('keeps failed batches and discarded definitions out of every other draft and registry', () => {
  const project = session()
  const rev = registryRevision()
  const a = project.begin()
  const b = project.begin()
  const untouched = project.read(a)
  expect(() => project.edit(a, [define, add, add])).toThrow(/edits\[2\].*Duplicate/)
  expect(project.read(a)).toBe(untouched)
  expect(() => project.edit(a, [add])).toThrow(/Unknown package/)
  project.edit(a, [define, add])
  expect(() => project.edit(b, [add])).toThrow(/Unknown package/)
  expect(() => project.edit(a, [{ ...define, behavior: behavior.replace('run &&', 'typo &&') }])).toThrow(/typo/)
  project.rollback(a)
  expect(project.read(b)).toBe(untouched)
  expect(() => project.commit(a)).toThrow(/Unknown draft/)
  expect(registryRevision()).toBe(rev)
  expect(getPackage(manifest.id)).toBeUndefined()
})

it('rejects stale revisions without consuming their drafts', () => {
  const project = session()
  const first = project.begin(0)
  const other = project.begin(0)
  project.edit(first, [{ op: 'settings', name: 'First' }])
  project.edit(other, [{ op: 'settings', name: 'Other' }])
  project.commit(first)
  expect(() => project.begin(0)).toThrow(/Expected revision 0, current revision is 1/)
  expect(() => project.commit(other)).toThrow(/Expected revision 0, current revision is 1/)
  expect(project.read(other).name).toBe('Other')
  expect(project.read().name).toBe('First')
  project.rollback(other)
})

it('stores named controller settings without mutating the shared layout or persisting endpoints', () => {
  const project = session()
  const id = project.begin()
  project.edit(id, [define, add])
  const before = project.read(id)
  const plc = { name: 'Main', runsOn: 'app', protocol: 'serve', connect: true } as const
  const plcs = [plc, { ...plc, name: 'Cell' }]
  project.edit(id, [{ op: 'settings', plcs }])
  expect(project.read(id).scene.parts).toBe(before.scene.parts)
  expect(before.scene.plcs).toBeUndefined()
  expect(session(JSON.parse(project.save(id))).read().scene.plcs).toEqual(plcs)
  expect(() => project.edit(id, [{ op: 'settings', plcs: [plc, { ...plc, name: 'MAIN' }] }])).toThrow(/repeats/)
  const connection = { ...plc, endpoint: 'local' }
  expect(() => project.edit(id, [{ op: 'settings', plcs: [connection] }])).toThrow(/Invalid controller/)
  project.edit(id, [{ op: 'settings', plcs: [] }, { ...add, id: 'two' }])
  expect(project.read(id).scene.plcs).toBeUndefined()
  expect(project.read(id).scene.parts).toHaveLength(2)
  expect(before.scene.parts).toHaveLength(1)
})

it('returns located compiler diagnostics, permits correction and shares unchanged resources', () => {
  const project = session()
  const id = project.begin()
  project.edit(id, [define, add])
  const before = project.read(id)
  project.edit(id, [{ op: 'program', source: 'VAR x : BOOL; END_VAR\nx := ;' }])
  const errors = project.validate(id)
  expect(errors[0]).toMatch(/program.*:/)
  errors.length = 0
  expect(() => project.commit(id)).toThrow(AuthorError)
  expect(project.revision).toBe(0)
  project.edit(id, [program, { op: 'tests', tests: [{ duration: 1, checks: [{ at: 1, tag: 'Run', equals: true }] }] }])
  expect(project.read(id).scene).toBe(before.scene)
  expect(project.read(id).packages).toBe(before.packages)
  expect(project.commit(id)).toBe(1)
})

it('binds each changed configuration before commit and does not cache a stale failure', () => {
  const project = session()
  const id = project.begin()
  project.edit(id, [define, add, { ...add, id: 'bad', params: { run: 'constructor' } }])
  expect(project.validate(id)).toEqual([expect.stringMatching(/^bad: .*Invalid/i)])
  expect(() => project.commit(id)).toThrow(/bad:/)
  project.edit(id, [{ op: 'update', id: 'bad', params: { run: 'Start' } }])
  expect(project.validate(id)).toEqual([])
  project.commit(id)
})

it('publishes immutable inputs, carries the subtree and preserves unaffected rows', () => {
  const data = emptyProject('Local')
  const project = session(data)
  data.name = 'Foreign'
  expect(project.read().name).toBe('Local')
  const id = project.begin()
  const params = { enabled: false }
  project.edit(id, [define, add, { ...add, id: 'two', parent: 'one', position: [1, 0, 0], params }, { ...add, id: 'three' }])
  params.enabled = true
  const original = project.read(id)
  expect(original.scene.parts[1]?.params).toMatchObject({ enabled: false })
  expect(() => { original.scene.parts[0]!.position[0] = 12 }).toThrow()
  expect(() => { original.packages![0]!.name = 'Edited' }).toThrow()
  project.edit(id, [{ op: 'update', id: 'one', position: [2, 0, 0], rotation: Math.PI / 2 }])
  const moved = project.read(id)
  expect(moved.scene.parts[1]?.position).toEqual([2, 0, -1])
  expect(moved.scene.parts[2]).toBe(original.scene.parts[2])
  expect(moved.packages).toBe(original.packages)
  project.edit(id, [{ op: 'remove', ids: ['one'] }])
  expect(project.read(id).scene.parts).toEqual([original.scene.parts[2]])
})

it('rejects malformed edits and loader repairs without publishing partial results', () => {
  const project = session()
  const id = project.begin()
  project.edit(id, [define, add])
  const original = project.read(id)
  for (const edit of [
    { op: 'unknown' }, { ...add, id: 'second', parent: 'missing' }, { ...add, id: 'second', position: [0, 1] },
    { op: 'update', id: 'one', params: { enabled: 'true' } }, { op: 'update', id: 'one', params: { bogus: 5 } },
    { op: 'update', id: 'one', params: { constructor: 'x' } }, { op: 'remove', ids: ['one', 'unknown'] },
    { op: 'update', id: 'one', rotation: Number.NaN }, { ...program, scanMs: 0 }, { ...program, controller: {} },
    { op: 'tests', tests: [{ duration: -1 }] }, { op: 'settings', simHz: 1 }, { op: 'settings', typo: 'a' },
  ]) {
    expect(() => project.edit(id, [{ op: 'settings', name: 'No' }, edit as ProjectEdit])).toThrow(AuthorError)
    expect(project.read(id)).toBe(original)
  }
})

it('reports load repairs and refuses to silently discard older scenes', () => {
  expect(session({ ...emptyProject(), simHz: 1 }).repairs.join()).toContain('simHz')
  const scenes = ['one', 'two'].map(id => ({ id, name: id, scene: emptyProject().scene }))
  expect(() => session({ version: 3, name: 'Multiple', scenes })).toThrow(/Split/)
  expect(() => session({ version: 999, scene: {} })).toThrow(/newer version/)
})
