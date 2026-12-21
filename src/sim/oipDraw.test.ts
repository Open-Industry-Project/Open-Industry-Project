import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import { evalPartGeometry } from '../core/geometry/geometryEval'
import { partFingerprint } from '../core/parts/partOrigin'
import type { PackageManifest } from '../core/parts/partPackage'
import { clearPackages } from '../core/parts/partRegistry'
import { behaviorOnlyChange } from '../core/parts/partReload'
import { validatePartPackage } from '../core/parts/partValidate'
import { PROJECT_VERSION } from '../core/project/project'
import { folderFilesToProject, projectToFolderFiles } from '../core/project/projectFolder'
import { arrayInstanceDeltas } from '../core/rig/rigPose'
import { SCENE_VERSION, type SceneJSON, type SdkPart } from '../core/types'
import { buildPackage, manifestOfPackage } from './buildPackage'
import { runComponentTrial } from './componentTrial'
import initContacts from './contactModule'
import { SimulationEngine } from './engine'
import { lanes, pilot } from './fixtures/oipPilots'
import { validatePart } from './validatePart'

const contacts = await initContacts()
afterEach(() => clearPackages())

const rig: PackageManifest = {
  id: 'example.posts', name: 'Posts',
  geometry: { kind: 'rig', links: [], joints: [] },
}

const posts = `oip Posts {
  param count: number = 3;
  param alternate: bool = true;
  geometry { box "rail" (1, 0.1, 0.1); }
  fn postSize(n: number) -> vec3 { return vec3(0.04, 0.5 + n / 10, 0.04); }
  draw {
    mesh posts { link: "rail", instanced: true, finish: "frame" };
    box posts(postSize(count), vec3(0, 0, 0));
    let n = count;
    let p = vec3(1, 2, 3);
    for i in 0..n {
      n = n - 1;
      if alternate && mod(i, 2) == 0 { p = vec3(p.z, p.x, p.y); }
      else { p.y = 7; }
      instance posts(p);
    }
  }
}`

it('binds a generated link and evaluates draw loops with independent locals per placement', () => {
  const result = validatePart(rig, posts)
  expect(result.diagnostics).toEqual([])
  expect(result.package?.scriptLinks).toEqual(['rail'])
  const positions = (params: Record<string, number | boolean>) =>
    evalPartGeometry(posts, params)?.[0]?.instances?.map(i => i.position)
  expect(positions({})).toEqual([[3, 1, 2], [3, 7, 2], [2, 3, 7]])
  expect(positions({ count: 2.5, alternate: false })).toEqual([[1, 7, 3], [1, 7, 3]])
  expect(positions({ count: 0 })).toEqual([])
  expect(positions({ count: 1 })).toEqual([[3, 1, 2]])
})

it('checks conditional references and rejects broken default geometry before accepting a save', () => {
  const extra = 'mesh tip { link: "absent", material: "zinc", omitEmpty: true }; if buttTail() { box tip(postSize(1), postSize(1)); }'
  const refs = validatePart(rig, posts.replace('let n = count;', extra + ' let n = count;'))
  expect(refs.ok).toBe(false)
  expect(refs.diagnostics).toEqual(expect.arrayContaining([
    expect.objectContaining({ code: 'unknown_link' }),
    expect.objectContaining({ message: expect.stringContaining('zinc') }),
  ]))
})

it('names the line of the command that fails, or of the mesh that nothing drew on', () => {
  const line = (source: string) => {
    const { ok, diagnostics } = validatePart(rig, source)
    expect(ok).toBe(false)
    return diagnostics.find(d => d.code === 'invalid_drawing')?.line
  }
  expect(line(posts.replace('postSize(count)', 'postSize(-8)'))).toBe(8)
  expect(line(posts.replace('let n = count;', `let n = count;
    mesh tip {};
    if count > 9 { box tip(postSize(1), postSize(1)); }`))).toBe(10)
})

it('checks the options of a mesh that the default settings leave out', () => {
  const source = posts.replace('let n = count;', `let n = count;
    mesh fan { omitEmpty: true, instanced: true, finish: "frame", friction: 0.3, spin: { radius: 0.1, axis: [0, 1, 0], speed: "count" } };
    if count > 9 { box fan(postSize(1), postSize(1)); instance fan(postSize(1)); }`)
  expect(validatePart(rig, source).diagnostics.map(d => d.message)).toEqual([
    expect.stringContaining('spin.axis must be'), expect.stringContaining('finish "frame" has no grain'),
    expect.stringContaining('friction but no collision'),
  ])
})

it('refreshes the mesh on a drawing helper edit and retains the passive rig and contacts', async () => {
  const pkg = buildPackage(rig, posts)
  const edited = buildPackage(rig, posts.replace('0.5 + n', '0.6 + n'))
  expect(behaviorOnlyChange(pkg, edited)).toBe(false)
  expect(evalPartGeometry(pkg.behavior, {})![0]!.desc.positions)
    .not.toEqual(evalPartGeometry(edited.behavior, {})![0]!.desc.positions)
  const run = new SimulationEngine(contacts, {
    version: SCENE_VERSION, packages: [pkg],
    parts: [{ type: 'part', id: 'posts', packageId: pkg.id, position: [0, 0, 0], rotationY: 0, params: {} }],
  })
  try {
    run.step()
    const group = () => run.world['partGroups'].get('posts')!
    const body = group().bodies[0]
    expect(body).toBeDefined()
    run.input({ type: 'reloadPackage', pkg: edited })
    run.step()
    expect(group().bodies[0]).toBe(body)
    expect(group().rigs![0]!.pkg.behavior).toBe(edited.behavior)
  } finally { run.dispose() }
})

it('keeps the roller render template on logic edits and refreshes it on profile edits', () => {
  const folder = 'examples/oip-script/roller-conveyor/'
  const manifest = JSON.parse(readFileSync(folder + 'manifest.json', 'utf8'))
  const source = readFileSync(folder + 'behavior.oips', 'utf8')
  const pkg = buildPackage(manifest, source)
  const logic = buildPackage(manifest, source.replace('return reach;', 'return reach + 0.01;'))
  const mesh = buildPackage(manifest, source.replace('0.063, -0.938', '0.064, -0.938'))
  expect(behaviorOnlyChange(pkg, logic)).toBe(true)
  expect(behaviorOnlyChange(pkg, mesh)).toBe(false)
})

it('hot reloads a rail fillet on the running belt without replacing the conveyor body', async () => {
  const folder = 'examples/oip-script/belt-transfer/'
  const manifest = JSON.parse(readFileSync(folder + 'manifest.json', 'utf8'))
  const source = readFileSync(folder + 'behavior.oips', 'utf8')
  const pkg = buildPackage(manifest, source)
  const edited = buildPackage(manifest, source.replace('0.1, 6)', '0.05, 6)'))
  expect(behaviorOnlyChange(pkg, edited)).toBe(false)
  const before = evalPartGeometry(pkg.behavior, {})!
  const after = evalPartGeometry(edited.behavior, {})!
  expect(after[0]!.desc.positions).not.toEqual(before[0]!.desc.positions)
  expect(after.slice(1)).toEqual(before.slice(1))

  const run = new SimulationEngine(contacts, {
    version: SCENE_VERSION, packages: [pkg],
    parts: [{ type: 'part', id: 'belt', packageId: pkg.id, position: [0, 0, 0], rotationY: 0, params: {} }],
  })
  try {
    run.input({ type: 'setDrivenTags', tags: ['Enable'] })
    run.input({ type: 'setTags', tags: { Enable: true } })
    for (let i = 0; i < 5; i++) run.step()
    const group = () => run.world['partGroups'].get('belt')!
    const bed = group().bodies[0]
    expect(bed).toBeDefined()
    expect(run.world.behaviorTagWrites().Running).toBe(true)
    run.input({ type: 'reloadPackage', pkg: edited })
    run.step()
    expect(group().bodies[0]).toBe(bed)
    expect(group().rigs![0]!.pkg.behavior).toBe(edited.behavior)
    expect(run.world.behaviorTagWrites().Running).toBe(true)
  } finally { run.dispose() }
})

describe('oip geometry', () => {
  const rackDir = 'examples/oip-script/shelf-rack/'
  const manifest: PackageManifest = JSON.parse(readFileSync(rackDir + 'manifest.json', 'utf8'))
  const rack = buildPackage(manifest, readFileSync(rackDir + 'behavior.oips', 'utf8'))

  it('keeps generated links out of the saved manifest and rebuilds them exactly once on open', () => {
    const blade = pilot('blade-stop', 'oip')
    const files = projectToFolderFiles({
      version: PROJECT_VERSION, name: 'Rig', packages: [blade, rack], scene: { version: SCENE_VERSION, parts: [] },
    })
    const saved = files.find(f => f.path === 'parts/' + blade.id + '/manifest.json')!
    expect(JSON.parse(String(saved.contents)).geometry.links).toEqual([])
    const result = folderFilesToProject(files, { bakePart: (json, text) => ({ package: buildPackage(JSON.parse(json), text) }) })
    if (!result.ok) throw Error(result.errors.join('\n'))
    expect(projectToFolderFiles(result.project)).toEqual(files)
    const opened = result.project.packages!.find(pkg => pkg.id === blade.id)!
    expect(opened.geometry).toEqual(blade.geometry)
    expect(partFingerprint(opened)).toBe(partFingerprint(blade))
    expect(validatePartPackage({ ...opened, scriptLinks: ['missing'] })).toContainEqual(expect.objectContaining({ field: 'scriptLinks' }))
  })

  it('combines authored and generated links without retaining deleted colliders or sharing cached links', () => {
    const mixed: PackageManifest = {
      ...manifest, geometry: { kind: 'rig', joints: [], links: [{ name: 'root', offset: [0, 0, 0], shape: { kind: 'frame' } }] },
    }
    const source = 'oip Base { geometry { box "top" (1, 0.1, 1) parent "root"; cylinder "pin" (0.01, 0.1); } }'
    const a = buildPackage(mixed, source)
    const b = buildPackage(manifestOfPackage(a), source)
    expect(manifestOfPackage(b).geometry).toEqual(mixed.geometry)
    if (a.geometry.kind !== 'rig' || b.geometry.kind !== 'rig') throw Error('missing rig')
    expect(a.geometry.links[1]).not.toBe(b.geometry.links[1])
    const removed = buildPackage(manifestOfPackage(b), source.replace('cylinder "pin" (0.01, 0.1);', ''))
    expect(removed.geometry).toMatchObject({ links: [{ name: 'root' }, { name: 'top' }] })
    for (const bad of [source.replace('"top"', '"root"'), source.replace('"root"', '"unknown"')]) {
      expect(validatePart(mixed, bad).diagnostics).toContainEqual(expect.objectContaining({
        code: 'invalid_rig', kind: 'rig', line: 1, column: bad.indexOf('box "') + 5,
      }))
    }
  })

  it('attaches a moving solid and a centered row of decorative pins to a script frame', () => {
    const fixture: PackageManifest = {
      id: 'example.stop-frame', name: 'Stop frame', geometry: { kind: 'rig', links: [], joints: [
        { name: 'lift', type: 'prismatic', link: 'pivot', axis: [0, 1, 0], min: 0, max: 0.1 },
      ] },
    }
    const pkg = buildPackage(fixture, `oip StopFrame {
    input extend: bool = "Extend";
    param span: number = 1.4;
    geometry {
      frame "pivot" at (0, 0.15, 0);
      box "bar" (span, 0.08, 0.08) at (0, -0.1, 0) parent "pivot" color (1, 1, 1);
      cylinder "pin" (0.02, 0.06) at (0, -0.03, 0) parent "pivot" repeat 4 by (0.25, 0, 0) centered visual;
    }
    joint "lift" = move(extend, 0.1, 0.2);
  }`)
    if (pkg.geometry.kind !== 'rig') throw Error('missing rig')
    const pin = pkg.geometry.links[2]!
    expect(pin).toMatchObject({ parent: 'pivot', collision: 'none' })
    expect(arrayInstanceDeltas(pin.array!, {}).map(p => p[0])).toEqual([-0.375, -0.125, 0.125, 0.375])
    const trial = runComponentTrial(contacts, pkg, [
      { inputs: { Extend: false }, params: { span: 1.9 }, expect: { 'links.bar.size.x': 1.9, 'links.pin.copies': 4 } },
      { inputs: { Extend: true }, steps: 6, expect: { 'joints.lift': 0.05, 'links.pin.radius': 0.02 } },
      { inputs: { Extend: true }, steps: 6, expect: { 'joints.lift': 0.1 } },
    ])
    expect(trial.failures).toEqual([])
  })

  it('settles a box on the last generated shelf and drops it when the rack is resized', () => {
    const base = lanes(1, 0, 0)
    const box = base.parts.find(p => p.id === 'box0')! as SdkPart
    const scene = (levels: number, pitch: number): SceneJSON => ({
      version: SCENE_VERSION, packages: [rack, base.packages!.find(pkg => pkg.id === box.packageId)!],
      parts: [
        { type: 'part', packageId: rack.id, id: 'rack', params: { levels, pitch }, position: [0, 0, 0], rotationY: 0 },
        { ...box, position: [0, 1.9, 0] },
      ],
    })
    const run = new SimulationEngine(contacts, scene(3, 0.5), { hz: 60 })
    try {
      const settle = (top: number) => {
        for (let i = 0; i < 100; i++) run.step()
        const { ids, positions } = run.world.frame()
        expect(positions[1]).toBeCloseTo(top + 0.1, 2)
        expect(run.world.cargoContacts().get(ids[0]!)).toContain('rack')
      }
      settle(1.5)
      const group = run.world['partGroups'].get('rack')!
      const painted = buildPackage(manifestOfPackage(rack), rack.behavior.replace('metalness 0.45', 'metalness 0.25'))
      run.input({ type: 'reloadPackage', pkg: painted })
      run.step()
      expect(run.world['partGroups'].get('rack')).toBe(group)
      expect(group.rigs![0]!.pkg.geometry).toEqual(painted.geometry)
      expect(run.world.cargoContacts().get(run.world.frame().ids[0]!)).toContain('rack')
      run.world.updateScene(scene(2, 0.6))
      settle(1.2)
      expect(run.world.physicsErrors.steps).toBe(0)
    } finally { run.dispose() }
  })
})
