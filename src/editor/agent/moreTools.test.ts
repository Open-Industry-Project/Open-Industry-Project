// The agent tools for part definitions, the program by POU, seeing the scene, and the agent's own history
// (partTools.ts, programTools.ts, viewTools.ts). tools.test.ts covers the original list and the shared rules.
import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { callAgentTool, type AgentController, type AgentImageResult, type AgentToolContext } from './tools'
import { EditorStore } from '../store/store'
import { getPackage, onPackagesChanged, registerPackage, registryRevision, unregisterPackage } from '../../core/parts/partRegistry'
import { PACKAGE_FORMAT, type PartPackage } from '../../core/parts/partPackage'
import { EMPTY_OIP_PART } from '../../core/parts/oipSource'
import { CARGO_KIND_BOX } from '../../core/frame'
import type { BoxFrame } from '../../core/frame'
import type { SdkPart } from '../../core/types'
import { parseGlb } from '../../core/glbBox'
import { oipBytesToProject, projectToOipBytes } from '../../core/project/projectArchive'
import { buildPackage } from '../../sim/buildPackage'
import { bakePart } from '../parts/bakePart'
import type { PartSequenceAsk, PartSequenceReply } from '../project/partSequence'
import { checkSequence } from './checkSequence'
import { oipScriptExample } from './oipScriptGuide'

const LIFT_BEHAVIOR = "definePart({\n  params: { height: { type: 'number', default: 0.5, min: 0, max: 2 } },\n  step(ctx) {},\n})\n"

const LIFT: PartPackage = {
  format: PACKAGE_FORMAT,
  id: 'agent.lift',
  name: 'Agent Lift',
  category: 'Equipment',
  params: { height: { type: 'number', default: 0.5, min: 0, max: 2 } },
  behavior: LIFT_BEHAVIOR,
  geometry: { kind: 'rig', links: [{ name: 'body', shape: { kind: 'box', size: [1, 0.4, 1] }, offset: [0, 0.2, 0] }], joints: [] },
}

function ctx(controller: AgentController | null = null): AgentToolContext {
  const store = new EditorStore()
  store.setBundledPackages([LIFT])
  return { store, controller }
}

async function ok(c: AgentToolContext, name: string, args: unknown = {}): Promise<unknown> {
  const r = await callAgentTool(c, name, args)
  if (!r.ok) throw new Error(`${name} refused: ${r.error}`)
  return r.value
}

async function refused(c: AgentToolContext, name: string, args: unknown = {}): Promise<string> {
  const r = await callAgentTool(c, name, args)
  if (r.ok) throw new Error(`${name} was expected to refuse`)
  return r.error
}

async function edit(c: AgentToolContext, op: Record<string, unknown>): Promise<Record<string, unknown>> {
  return ((await ok(c, 'apply_edits', { edits: [op] })) as { results: Record<string, unknown>[] }).results[0]!
}

const refusedEdit = (c: AgentToolContext, op: Record<string, unknown>): Promise<string> => refused(c, 'apply_edits', { edits: [op] })

const created: string[] = []
beforeEach(() => registerPackage(LIFT))
afterEach(() => {
  unregisterPackage(LIFT.id)
  for (const id of created.splice(0)) unregisterPackage(id)
})

describe('agent tools: the Part SDK', () => {
  it('validates callback drafts but directs their checkpoint tests to run_test', async () => {
    const c = ctx()
    expect(await ok(c, 'check_part', { id: LIFT.id })).toMatchObject({ ok: true })
    expect(await ok(c, 'check_part', { id: LIFT.id, sequence: [{}] })).toMatchObject({
      ok: false, test: { failures: [expect.stringMatching(/JavaScript callbacks.*run_test/)] },
    })
  })

  it('tests the published 10,000 lane counter on a draft without replacing a registered package', async () => {
    const c = ctx()
    const guide = await ok(c, 'get_part_sdk', { capabilities: 'oip' }) as {
      snippets: { laneCounter: string }; verification: { laneCounterSequence: unknown[] }
    }
    expect(guide.verification).toMatchObject({ portBudget: expect.stringContaining('UTF-8') })
    const behavior = guide.snippets.laneCounter.replaceAll('; 16]', '; 10000]')
    const draft = { id: LIFT.id, behavior, sequence: guide.verification.laneCounterSequence }
    const revision = registryRevision()
    const reply = await ok(c, 'check_part', draft)
    expect(reply).toMatchObject({
      ok: true, params: ['eyes', 'counts'],
      test: { checks: 4, checkpoints: 3, steps: 4, failures: [], omitted: 0 },
    })
    expect(JSON.stringify(reply).length).toBeLessThan(1500)
    expect(registryRevision()).toBe(revision)
    expect(getPackage(LIFT.id)).toBe(LIFT)
    expect(await ok(c, 'check_part', { ...draft, behavior: behavior.replace('eyes[i]', 'eyes[10000]') })).toMatchObject({
      ok: false, diagnostics: [{ code: 'invalid_value' }],
    })
    // 3,348 bytes per name still fit until the binder reserves the index suffix.
    const wide = behavior.replace('"Eye"', '"' + 'É'.repeat(1674) + '"')
    expect(await ok(c, 'check_part', { ...draft, behavior: wide })).toMatchObject({
      ok: false, diagnostics: [{ kind: 'load', message: expect.stringContaining('inputs exceed the port binding budget') }],
    })
  })

  it('runs the SDK sequence, refuses invalid and feedback inputs and counts failures past the report budget', async () => {
    const c = ctx()
    const { manifest, behavior, sequence } = await ok(c, 'get_part_sdk', { example: 'array-io' }) as {
      manifest: object; behavior: string; sequence: unknown[]
    }
    const check = (items: unknown[]) => ok(c, 'check_part', { manifest, behavior, sequence: items })
    expect(await check(sequence)).toMatchObject({ ok: true, test: { checks: 9, failures: [] } })
    for (const input of ['Eye[10000]', 'Lamp[9999]']) {
      expect(await check([{ inputs: { [input]: true } }])).toMatchObject({
        ok: false, test: { failures: ['Checkpoint 1: Unknown input ' + input] },
      })
    }
    const expected = Object.fromEntries(Array.from({ length: 50 }, (_, i) => ['tags.Lamp[' + i + ']', true]))
    const result = await check([{ expect: expected }]) as { test: { failures: string[] } }
    expect(result).toMatchObject({ ok: false, test: { checks: 50, omitted: 30 } })
    expect(result.test.failures).toHaveLength(20)
    expect(result.test.failures[0]).toBe('Step 1 tags.Lamp[0] expected true, got false')
    const longKey = 'tags.' + 'x'.repeat(500)
    const missing = await check([{ expect: { [longKey]: false } }]) as { test: { failures: string[] } }
    expect(missing).toMatchObject({ ok: false, test: { checks: 1, omitted: 0 } })
    expect(missing.test.failures[0]).toHaveLength(400)
  })

  it('starts with passive OIP and checks the lane counter before replacing the live part', async () => {
    const c = ctx()
    const id = 'agent.lanes'
    created.push(id)
    await ok(c, 'save_part_definition', { create: true, id, name: 'Lane counters' })
    expect(getPackage(id)?.behavior).toBe(EMPTY_OIP_PART)
    const guide = await ok(c, 'get_part_sdk', { capabilities: 'oip' }) as { snippets: { laneCounter: string } }
    const behavior = guide.snippets.laneCounter
    const bad = { id, behavior: behavior.replace('eyes[i]', 'eyes[16]') }
    expect(await ok(c, 'check_part', bad)).toMatchObject({
      ok: false, diagnostics: [{ code: 'invalid_value', line: expect.any(Number), column: expect.any(Number) }],
    })
    expect(await refused(c, 'save_part_definition', bad)).toMatch(/\[invalid_value\] \(line \d+:\d+\)/)
    expect(getPackage(id)?.behavior).toBe(EMPTY_OIP_PART)
    await ok(c, 'save_part_definition', { id, behavior })
    expect(getPackage(id)?.params).toMatchObject({
      eyes: { dir: 'in', length: 16, stType: 'BOOL' }, counts: { dir: 'out', length: 16, stType: 'DINT' },
    })
  })

  it('pages scalar declarations and bindings without truncating the project', async () => {
    const c = ctx()
    const id = 'agent.channels'
    created.push(id)
    const width = 240
    const behavior = 'oip Wires {\n' + Array.from({ length: width }, (_, i) =>
      `input eye${i}: bool = "Eye${i}"; output light${i}: bool = "Light${i}";`).join('\n') + '\n' +
      Array.from({ length: width }, (_, i) => `write light${i} = eye${i};`).join('\n') + '\n}'
    const made = await ok(c, 'save_part_definition', { create: true, id, name: 'Panel', behavior }) as { params: string[]; paramsOmitted: number }
    expect(made.params).toHaveLength(200)
    expect(made.paramsOmitted).toBe(280)
    expect(await ok(c, 'get_catalog', { id, source: 'auto' })).toMatchObject({ paramsOmitted: 280, outline: expect.any(String) })
    const [row] = await ok(c, 'get_catalog', { query: id }) as { tags: string[]; tagsOmitted: number }[]
    expect(row!.tags).toHaveLength(32)
    expect(row!.tagsOmitted).toBe(448)
    const keys: string[] = []
    for (let offset: number | undefined = 0; offset !== undefined;) {
      const page = await ok(c, 'get_catalog', { id, offset }) as { params: object; nextOffset?: number }
      expect(Object.keys(page.params).length).toBeLessThanOrEqual(200)
      keys.push(...Object.keys(page.params))
      offset = page.nextOffset
    }
    expect(keys).toEqual(Object.keys(getPackage(id)!.params))
    const { id: placed } = await edit(c, { op: 'add', package: id, position: [0, 0, 0], params: { light239: 'Cell::High' } }) as { id: string }
    const scene = await ok(c, 'get_scene', { package: id }) as { parts: { tags: object; tagsOmitted: number }[] }
    expect(Object.keys(scene.parts[0]!.tags)).toHaveLength(32)
    expect(scene.parts[0]!.tagsOmitted).toBe(448)
    const first = await ok(c, 'get_scene', { id: placed }) as { part: SdkPart; nextOffset: number }
    expect(Object.keys(first.part.params)).toHaveLength(200)
    expect(first.nextOffset).toBe(200)
    const chosen = await ok(c, 'get_scene', { id: placed, names: ['light239'] }) as { part: SdkPart; params: object }
    expect(chosen.part.params).toEqual({ light239: 'Cell::High' })
    expect(chosen.params).toMatchObject({ light239: { dir: 'out', stType: 'BOOL' } })
    expect(await refused(c, 'get_catalog', { id, offset: -1 })).toMatch(/offset/)
    expect(await refused(c, 'get_scene', { id: placed, names: ['eye0'], offset: 0 })).toMatch(/names/)
    expect(await refused(c, 'get_catalog', { id, names: keys })).toMatch(/200/)
    expect(Object.keys((c.store.getState().scene.parts.find(p => p.id === placed) as SdkPart).params)).toHaveLength(480)
  })

  it('keeps array ports compact through catalog, placement, behavior edits and a project archive', async () => {
    const c = ctx()
    const id = 'agent.wide'
    const { manifest, behavior } = await ok(c, 'get_part_sdk', { example: 'array-io' }) as { manifest: object; behavior: string }
    created.push(id)
    await ok(c, 'save_part_definition', { create: true, id, name: 'Alarm lanes', manifest, behavior })
    expect(await ok(c, 'get_catalog', { query: id })).toMatchObject([{
      tags: ['eyes (in BOOL[10000])', 'reset (in BOOL)', 'lamps (out BOOL[10000])'],
    }])
    const selected = await ok(c, 'get_catalog', { id, names: ['lamps'] }) as { params: object }
    expect(Object.keys(selected.params)).toEqual(['lamps'])
    expect(selected.params).toMatchObject({ lamps: { type: 'tag', dir: 'out', length: 10000, stType: 'BOOL' } })
    const params = { eyes: 'Cell::Sensor', lamps: 'Cell::Light', reset: 'Cell::Cancel' }
    const placed = await edit(c, { op: 'add', package: id, position: [0, 0, 0], params }) as { id: string }
    await ok(c, 'save_part_definition', { id, behaviorEdits: [{ old: 'latch[i] = !reset', new: 'latch[i] = reset' }] })
    const bytes = await projectToOipBytes(c.store.snapshotProject())
    const result = await oipBytesToProject(bytes, { bakePart })
    if (!result.ok) throw Error(result.errors.join('\n'))
    const pkg = result.project.packages!.find(p => p.id === id)!
    expect(pkg.behavior).toBe(behavior.replace('latch[i] = !reset', 'latch[i] = reset'))
    expect(pkg.params).toMatchObject({ eyes: { length: 10000 }, lamps: { length: 10000 } })
    expect(result.project.scene.parts.find(p => p.id === placed.id)?.params).toEqual(params)
  })

  it('merges manifest edits without copying generated links into the source', async () => {
    const c = ctx()
    const id = 'agent.stop'
    const { manifest, behavior } = await ok(c, 'get_part_sdk', { example: 'blade-stop' }) as { manifest: object; behavior: string }
    created.push(id)
    await ok(c, 'save_part_definition', { create: true, id, name: 'Stop', manifest, behavior })
    const links = [{ name: 'collider', offset: [0, 1, 0] }]
    for (const tool of ['check_part', 'save_part_definition']) {
      expect(await refused(c, tool, { id, links })).toContain('behavior.oips')
    }
    const joints = [{ name: 'raise', max: 0.65 }]
    expect(await ok(c, 'check_part', { id, joints })).toMatchObject({ ok: true })
    await ok(c, 'save_part_definition', { id, joints })
    expect(await ok(c, 'get_catalog', { id, source: 'manifest' })).toMatchObject({ geometry: { links: [], joints } })
    const g = getPackage(id)!.geometry
    expect(g.kind === 'rig' && g.links.filter(l => l.name === 'collider')).toHaveLength(1)
  })

  it('guides a new author from compiler capabilities through a checked example to a project part', async () => {
    const c = ctx()
    const toc = await ok(c, 'get_part_sdk') as { procedure: string[] }
    expect(toc.procedure[1]).toContain('OIP Script')
    expect(toc.procedure.join(' ')).toContain('draw.commands')
    const guide = await ok(c, 'get_part_sdk', { capabilities: 'oip' }) as { examples: { key: string }[] }
    expect(guide).toMatchObject({
      language: 'OIP Script', version: 1, files: { behavior: 'behavior.oips' },
      types: { ports: { bool: 'BOOL', dint: 'DINT' } },
      physical: { functions: { beam: expect.any(String), move: expect.any(String), position: expect.any(String) } },
      components: { kinds: { loadCell: { required: { link: 'rig name', tagParam: 'out REAL port' } } } },
      rigDiagnostics: expect.arrayContaining(['unknown_loadCell']),
      geometry: { limits: { links: 64, copiesPerLink: 256 }, shapes: { box: expect.any(String), cylinder: expect.any(String) } },
      draw: {
        commands: expect.arrayContaining([expect.stringMatching(/^lathe /), expect.stringMatching(/^instance /),
          expect.stringMatching(/^loft /), expect.stringMatching(/^sweep /), expect.stringMatching(/^extrude /), expect.stringMatching(/^transform /)]),
        functions: expect.arrayContaining(['gridPoint', 'gridCount']),
        limits: { vertices: expect.any(Number), instances: expect.any(Number) },
      },
      limits: { sourceBytes: 4 * 1024 * 1024, minOutputs: 1, inputs: 1048576, outputs: 1048576, loopDepth: 8 },
      diagnostics: { codes: expect.arrayContaining(['unknown_name', 'type_mismatch', 'limit']), columnBase: 1, lineBase: 1 },
    })
    expect(guide.examples.map(e => e.key)).toEqual(expect.arrayContaining([
      'cycle-counter', 'array-io', 'actuator-cycle', 'batch-sequence', 'sensor-debounce', 'conveyor-interlock',
      'diffuse-sensor', 'blade-stop', 'shelf-rack', 'accumulation-conveyor', 'profile-rail', 'roller-conveyor', 'belt-transfer', 'checkweigher', 'pallet-scale', 'speed-ramp',
    ]))
    for (const { key } of guide.examples) {
      const { name, manifest, behavior, sequence } = await ok(c, 'get_part_sdk', { example: key }) as {
        name: string; manifest: object; behavior: string; sequence: unknown[]
      }
      expect(sequence.length).toBeGreaterThan(0)
      expect(await ok(c, 'check_part', { manifest, behavior, sequence }), key).toMatchObject({
        ok: true, test: { checkpoints: sequence.length, failures: [], omitted: 0 },
      })
      if (key === 'roller-conveyor') {
        const bad = behavior.replace(/instance\s+\w+\(/, 'instance missing(')
        expect(await ok(c, 'check_part', { manifest, behavior: bad })).toMatchObject({
          ok: false, diagnostics: [{ code: 'unknown_name', message: expect.stringContaining('missing'), line: expect.any(Number) }],
        })
      }
      if (key !== 'cycle-counter') continue
      const id = 'agent.cycle-counter'
      created.push(id)
      expect(await ok(c, 'save_part_definition', { create: true, id, name, manifest, behavior })).toMatchObject({ id })
      expect(getPackage(id)?.behavior).toBe(behavior)
      const bad = 'oip Draft {\n  output ok: bool = "OK";\n  write ok = missing;\n}'
      expect(await ok(c, 'check_part', { id, behavior: bad })).toMatchObject({
        ok: false, diagnostics: [{ kind: 'load', code: 'unknown_name', message: expect.stringContaining('missing'), line: 3, column: 14 }],
      })
      expect(getPackage(id)?.behavior).toBe(behavior)
    }
    expect(await refused(c, 'get_part_sdk', { example: '../unknown' })).toContain('cycle-counter')
    expect(await refused(c, 'get_part_sdk', { capabilities: 'oip', section: 'Params' })).toContain('only one')
  })

  it('lists the guide, reads a section and finds a declaration', async () => {
    const c = ctx()
    const toc = (await ok(c, 'get_part_sdk')) as { sections: string[] }
    expect(toc.sections).toContain('Params')
    const params = (await ok(c, 'get_part_sdk', { section: 'params' })) as string
    expect(params.startsWith('## Params')).toBe(true)
    expect(params).not.toMatch(/\n## Behavior/)
    expect(await ok(c, 'get_part_sdk', { symbol: 'definePart' })).toMatch(/definePart/)
    expect(await refused(c, 'get_part_sdk', { section: 'no such heading at all' })).toMatch(/no section matching/)
  })

  it('a declaration too long to send answers with its members, and one member reads whole', async () => {
    const c = ctx()
    const list = (await ok(c, 'get_part_sdk', { symbol: 'PartContext' })) as string
    expect(list).toMatch(/so this is its member list/)
    expect(list).toMatch(/\n {2}sense: /)
    expect(list).toMatch(/\n {2}conveyorRunning/)
    expect(list.length).toBeLessThan(12000)
    const sense = (await ok(c, 'get_part_sdk', { symbol: 'PartContext.sense' })) as string
    expect(sense).toMatch(/An unknown beam reads as clear/)
    expect(sense).toMatch(/sense\(beam: string, index\?: number\): \{[\s\S]*hit: boolean[\s\S]*\};$/)
    expect(sense).not.toMatch(/weight\(link/)
    expect(await ok(c, 'get_part_sdk', { symbol: 'zoneAge' })).toMatch(/PartContext\.zoneAge\n[\s\S]*zoneAge\(zone: string/)
    expect(await refused(c, 'get_part_sdk', { symbol: 'PartContext.nope' })).toMatch(/PartContext has no member 'nope' \(it has: dt, simTime, /)
    expect(await refused(c, 'get_part_sdk', { symbol: 'NoSuchThing' })).toMatch(/no declaration or member/)
  })
})

describe('agent tools: part definitions', () => {
  it('get_catalog with source reads a definition as its folder holds it, with its footprint and where it is used', async () => {
    const c = ctx()
    const src = (await ok(c, 'get_catalog', { id: 'agent.lift', source: 'auto' })) as Record<string, unknown>
    expect(src).toMatchObject({ id: 'agent.lift', behavior: LIFT_BEHAVIOR, placed: [] })
    expect(src.kind).toMatch(/^built-in/)
    expect(src.manifest).toMatchObject({ id: 'agent.lift', geometry: { kind: 'rig' } })
    expect(src.footprint).toMatchObject({ length: 1, width: 1, top: 0.4 })
  })

  it('get_catalog with source reads one piece, and outlines a definition too large to send whole', async () => {
    const c = ctx()
    expect(await ok(c, 'get_catalog', { id: 'agent.lift', source: 'behavior' })).toBe(LIFT_BEHAVIOR)
    expect(await ok(c, 'get_catalog', { id: 'agent.lift', source: 'behavior', lines: [2, 3] })).toBe(LIFT_BEHAVIOR.split('\n').slice(1, 3).join('\n'))
    expect(await ok(c, 'get_catalog', { id: 'agent.lift', source: 'manifest' })).toMatchObject({ id: 'agent.lift', geometry: { kind: 'rig' } })
    expect(await ok(c, 'get_catalog', { id: 'agent.lift', source: 'outline' })).toMatchObject({
      manifest: { name: 'Agent Lift', geometry: { kind: 'rig', links: ['body (box)'], joints: [] } },
      behavior: { lines: 5, characters: LIFT_BEHAVIOR.length },
    })
    expect(await refused(c, 'get_catalog', { id: 'agent.lift', lines: [1, 2] })).toMatch(/goes with source: 'behavior'/)
    // a script past the limit: auto outlines it, and 'all' still sends it whole
    const long = LIFT_BEHAVIOR + `// ${'x'.repeat(30000)}\n`
    await ok(c, 'save_part_definition', { id: 'agent.lift', behavior: long })
    const big = (await ok(c, 'get_catalog', { id: 'agent.lift', source: 'auto' })) as { outline?: string; behavior: unknown }
    expect(big.outline).toMatch(/source: 'behavior' reads the script/)
    expect(big.behavior).toEqual({ lines: 6, characters: long.length })
    expect(((await ok(c, 'get_catalog', { id: 'agent.lift', source: 'all' })) as { behavior: string }).behavior).toBe(long)
  })

  it('save_part_definition changes a script by the text that differs and a rig by the link that differs', async () => {
    const c = ctx()
    const r = (await ok(c, 'save_part_definition', {
      id: 'agent.lift',
      behaviorEdits: [
        { old: 'max: 2 }', new: 'max: 3 }' },
        { old: 'step(ctx) {}', new: 'step(ctx) { ctx.clamp(0, 0, 1) }' },
      ],
      links: [
        { name: 'body', offset: [0, 0.5, 0] },
        { name: 'post', shape: { kind: 'box', size: [0.1, 1, 0.1] }, offset: [0, 0.5, 0] },
      ],
    })) as { params: string[] }
    expect(r.params).toEqual(['height'])
    expect(getPackage('agent.lift')?.params.height).toMatchObject({ max: 3 })
    const now = getPackage('agent.lift')!
    expect(now.behavior).toBe(LIFT_BEHAVIOR.replace('max: 2 }', 'max: 3 }').replace('step(ctx) {}', 'step(ctx) { ctx.clamp(0, 0, 1) }'))
    expect(now.geometry).toMatchObject({ links: [{ name: 'body', shape: { kind: 'box', size: [1, 0.4, 1] }, offset: [0, 0.5, 0] }, { name: 'post' }] })
    expect(c.store.getEditHistory().events).toHaveLength(1)
    expect(await refused(c, 'save_part_definition', { id: 'agent.lift', behaviorEdits: [{ old: 'no such text', new: '' }] })).toMatch(/behaviorEdits\[0\].old is not in the script/)
    expect(await refused(c, 'save_part_definition', { id: 'agent.lift', behaviorEdits: [{ old: 'e', new: '' }] })).toMatch(/occurs \d+ times/)
    expect(await refused(c, 'save_part_definition', { id: 'agent.lift', links: [{ name: 'bdy', offset: [0, 0, 0] }] })).toMatch(/the rig has no link 'bdy' \(it has: body, post\)/)
    expect(await refused(c, 'save_part_definition', { id: 'agent.lift', behavior: 'x', behaviorEdits: [{ old: 'a', new: 'b' }] })).toMatch(/not both/)
    // check_part takes the same pieces and keeps nothing
    const draft = (await ok(c, 'check_part', { id: 'agent.lift', links: [{ name: 'post', shape: null }] })) as { ok: boolean }
    expect(draft.ok).toBe(false)
    expect(getPackage('agent.lift')).toBe(now)
  })

  it('check_part says what the check-part CLI would of a draft that bakes, and leaves the registry alone', async () => {
    const c = ctx()
    const heard = vi.fn()
    const off = onPackagesChanged(heard)
    const rev = registryRevision()
    const turned = (await ok(c, 'check_part', { id: 'agent.lift', links: [{ name: 'body', rotation: [0, 90, 0] }] })) as { ok: boolean; warnings?: string[] }
    expect(turned.ok).toBe(true)
    expect(turned.warnings).toEqual([expect.stringContaining('link "body": rotation [0, 90, 0] turns more than a full turn; rotation is in radians')])
    // a draft with no id is in no registry, and is still measured
    const geometry = { kind: 'rig', links: [{ name: 'body', shape: { kind: 'box', size: [2, 1, 1] }, offset: [0, 0.5, 0] }], joints: [] }
    const fresh = (await ok(c, 'check_part', { manifest: { geometry }, behavior: 'oip Draft { passive; }' })) as Record<string, unknown>
    expect(fresh).toMatchObject({ ok: true, footprint: { length: 2, width: 1, bottom: 0, top: 1 }, measured: { model: { x: [-1, 1], y: [0, 1], z: [-0.5, 0.5] } } })
    expect(fresh.warnings).toBeUndefined()
    // a hidden link hides the links under it too, so none of them is model; they are still colliders
    const under = { kind: 'rig', links: [...geometry.links, { name: 'aux', shape: { kind: 'frame' }, offset: [1, 0, 0], hidden: true }, { name: 'stop', parent: 'aux', shape: { kind: 'box', size: [0.2, 1, 1] }, offset: [0, 0.5, 0] }], joints: [] }
    const hid = (await ok(c, 'check_part', { manifest: { geometry: under }, behavior: 'oip Draft { passive; }' })) as Record<string, unknown>
    expect(hid).toMatchObject({ ok: true, measured: { model: { x: [-1, 1] }, colliders: { x: [-1, 1.1] } } })
    off()
    expect(heard).not.toHaveBeenCalled()
    expect(registryRevision()).toBe(rev)
  })

  it('check_part judges the lanes for the load it is given', async () => {
    const c = ctx()
    // a deck 0.6 m wide with a guide 0.1 m into its lane: 0.5 m left
    const deck = { name: 'deck', shape: { kind: 'box', size: [2, 0.1, 0.6] }, offset: [0, 0.35, 0], conveys: true }
    const guide = { name: 'guide', shape: { kind: 'box', size: [0.4, 0.2, 0.2] }, offset: [0, 0.5, 0.3] }
    const draft = { manifest: { geometry: { kind: 'rig', links: [deck, guide], joints: [] } }, behavior: 'oip Draft { passive; }' }
    const lane = (r: Record<string, unknown>): string[] => ((r.warnings as string[] | undefined) ?? []).filter((w) => w.includes('"guide"'))
    expect(lane((await ok(c, 'check_part', draft)) as Record<string, unknown>)).toEqual([])
    expect(lane((await ok(c, 'check_part', { ...draft, load: [0.4, 0.45, 0.3] })) as Record<string, unknown>)).toEqual([])
    expect(lane((await ok(c, 'check_part', { ...draft, load: [0.4, 0.55, 0.3] })) as Record<string, unknown>)).toEqual([expect.stringContaining('leaves 0.5 m of it: the 0.55 m wide, 0.3 m high load does not fit')])
    expect(await refused(c, 'check_part', { ...draft, load: [0.4, 0, 0.3] })).toMatch(/'load' must be/)
  })

  it('check_part reports a misspelt manifest field and a script error, and keeps nothing', async () => {
    const c = ctx()
    const typo = (await ok(c, 'check_part', { id: 'agent.lift', manifest: { categry: 'Equipment' } })) as { ok: boolean; schema?: { path: string; message: string }[] }
    expect(typo.ok).toBe(false)
    expect(typo.schema?.[0]).toMatchObject({ path: 'manifest.categry', message: expect.stringMatching(/did you mean "category"/) })
    const broken = (await ok(c, 'check_part', { id: 'agent.lift', behavior: 'definePart({ step(ctx) { Math.random() } })' })) as { ok: boolean; diagnostics?: { kind: string }[] }
    expect(broken.ok).toBe(false)
    expect(broken.diagnostics?.[0]?.kind).toBe('determinism')
    const fine = (await ok(c, 'check_part', { id: 'agent.lift' })) as { ok: boolean; params: Record<string, unknown> }
    expect(fine.ok).toBe(true)
    expect(fine.params).toEqual(['height'])
    expect(c.store.getEditHistory().events).toHaveLength(0)
  })

  it('save_part_definition creates a checked definition, refuses typo ids without create, then apply_edits places it', async () => {
    const c = ctx()
    const behavior = 'oip LiftTable { param height: number = 0.5; passive; }'
    const r = (await ok(c, 'save_part_definition', { name: 'Lift Table', behavior })) as { id: string; footprint: Record<string, number> }
    created.push(r.id)
    expect(r.id).toBe('user.lift-table')
    expect(getPackage(r.id)?.behavior).toBe(behavior)
    expect(r.footprint).toMatchObject({ length: 0.6, top: 0.6 })
    expect(c.store.getState().userPackages.map((p) => p.id)).toContain('user.lift-table')
    await edit(c, { op: 'add', package: 'user.lift-table', position: [0, 0, 0] })
    expect(await refused(c, 'save_part_definition', { create: true, name: 'Again', id: 'user.lift-table' })).toMatch(/already exists/)
    expect(await refused(c, 'save_part_definition', { id: 'user.typo-id', behavior })).toMatch(/no part definition/)
    expect(await refused(c, 'save_part_definition', { name: 'Bad', behavior: 'oip Bad { output ok: bool = "Ok"; write ok = typo; }' })).toMatch(/was not kept:\n- load \[unknown_name\]/)
    expect(await refused(c, 'save_part_definition', { name: 'Owned', manifest: { assets: [] } })).toMatch(/'assets' is the app's to write/)
  })

  it('refuses a new JavaScript part, and edits one that is already JavaScript', async () => {
    const c = ctx()
    const geometry = LIFT.geometry
    for (const tool of ['check_part', 'save_part_definition']) {
      expect(await refused(c, tool, { ...(tool === 'check_part' ? {} : { name: 'New' }), manifest: { geometry }, behavior: LIFT_BEHAVIOR })).toMatch(/must be OIP Script.*frozen.*pass its 'id'/)
    }
    expect(c.store.getState().userPackages).toEqual([])
    const made = (await ok(c, 'save_part_definition', { name: 'Blank' })) as { id: string }
    created.push(made.id)
    for (const tool of ['check_part', 'save_part_definition']) {
      expect(await refused(c, tool, { id: made.id, behavior: LIFT_BEHAVIOR })).toMatch(/'Blank' is written in OIP Script/)
      await ok(c, tool, { id: LIFT.id, behavior: LIFT_BEHAVIOR.replace('max: 2', 'max: 3') })
    }
    expect(getPackage(made.id)?.behavior).toBe(EMPTY_OIP_PART)
    // a JavaScript part may move to OIP Script, and then stays there
    await ok(c, 'save_part_definition', { id: LIFT.id, behavior: 'oip Lift { param height: number = 0.5; passive; }' })
    expect(await refused(c, 'save_part_definition', { id: LIFT.id, behavior: LIFT_BEHAVIOR })).toMatch(/is written in OIP Script/)
  })

  it("save_part_definition edit is one undo step, and a built-in becomes this project's own version", async () => {
    const c = ctx()
    const behavior = LIFT_BEHAVIOR.replace("height: { type: 'number', default: 0.5, min: 0, max: 2 }", "height: { type: 'number', default: 0.5, min: 0, max: 2 }, speed: { type: 'number', default: 1 }")
    const r = (await ok(c, 'save_part_definition', { id: 'agent.lift', behavior, manifest: { name: 'Lift 2' } })) as { params: Record<string, unknown>; note?: string }
    expect(r.params).toEqual(['height', 'speed'])
    expect(r.note).toMatch(/its own version/)
    expect(getPackage('agent.lift')?.name).toBe('Lift 2')
    expect(c.store.getState().userPackages.some((p) => p.id === 'agent.lift')).toBe(true)
    expect(c.store.getEditHistory().events.at(-1)?.label).toBe('Agent: edit part Lift 2')
    c.store.undo()
    expect(getPackage('agent.lift')?.behavior).toBe(LIFT_BEHAVIOR)
    expect(await refused(c, 'save_part_definition', { id: 'agent.lift', behavior: 'definePart(' })).toMatch(/was not kept/)
    expect(await refused(c, 'save_part_definition', { id: 'agent.lift' })).toMatch(/give a change/)
  })

  it('import_asset fits a part that is just the model, and measures any other against its footprint', async () => {
    // a tracked part asset: 0.5 x 0.136 x 0.5 m, its underside at y -0.105 in its own frame
    const bytes = new Uint8Array(readFileSync(new URL('../../../public/part-assets/929d5eae36c065f460ac5bb80c287977bcf7c7d5596680a56ab2946d483cdb32.glb', import.meta.url)))
    const shell = { readModel: async () => ({ name: 'm.glb', bytes }) }
    const c = { ...ctx(), shell }
    // the default new part: one 0.6 m box node at y 0.3. The model replaces it whole, so the part is fitted to it:
    // it stands on the floor, with bounds and a collider of its size
    const single = (await ok(c, 'save_part_definition', { name: 'Single' })) as { id: string }
    created.push(single.id)
    const r0 = (await ok(c, 'import_asset', { id: single.id, link: 'body', path: 'C:/m.glb' })) as { fitted?: boolean; model: { min: number[] }; boundsHint?: string }
    expect(r0.fitted).toBe(true)
    expect(r0.model.min[1]).toBeCloseTo(0, 3)
    expect(r0.boundsHint).toBeUndefined()
    const geometry = getPackage(single.id)!.geometry as { links: { name: string; hidden?: boolean }[]; bounds?: { top: number } }
    expect(geometry.links.map((l) => l.name)).toEqual(['body', 'collider'])
    expect(geometry.bounds?.top).toBeCloseTo(0.136, 2)
    // a part with more than the model is the author's arrangement: left as it is, and measured against its footprint
    const loose = (await ok(c, 'save_part_definition', {
      name: 'Loose',
      manifest: {
        geometry: {
          kind: 'rig',
          links: [
            { name: 'body', shape: { kind: 'box', size: [0.6, 0.6, 0.6] }, offset: [0, 0.3, 0] },
            { name: 'lamp', parent: 'body', shape: { kind: 'box', size: [0.1, 0.1, 0.1] }, offset: [0, 0.35, 0] },
          ],
          joints: [],
          // declared smaller than the model, which then sticks out of it
          bounds: { length: 0.2, width: 0.2, top: 0.2 },
        },
      },
    })) as { id: string }
    created.push(loose.id)
    const r1 = (await ok(c, 'import_asset', { id: loose.id, link: 'body', path: 'C:/m.glb' })) as { fitted?: boolean; model: { min: number[]; max: number[] }; boundsHint?: string }
    expect(r1.fitted).toBeUndefined()
    expect(r1.model.min[1]).toBeCloseTo(0.195, 2)
    expect(r1.boundsHint).toMatch(/underside is at y 0\.195/)
    // a part whose link and bounds already fit the model gets no hint
    const fitted = (await ok(c, 'save_part_definition', {
      name: 'Fitted',
      manifest: { geometry: { kind: 'rig', links: [{ name: 'body', shape: { kind: 'box', size: [0.5, 0.14, 0.5] }, offset: [0, 0.105, 0] }], joints: [], bounds: { length: 0.5, width: 0.5, top: 0.14 } } },
    })) as { id: string }
    created.push(fitted.id)
    const r2 = (await ok(c, 'import_asset', { id: fitted.id, link: 'body', path: 'C:/m.glb' })) as { boundsHint?: string }
    expect(r2.boundsHint).toBeUndefined()
  })

  it('import_asset needs the desktop shell, and names the links a part has', async () => {
    const c = ctx()
    expect(await refused(c, 'import_asset', { id: 'agent.lift', link: 'body', path: 'C:/m.glb' })).toMatch(/needs the desktop app/)
    const shell = { readModel: async () => ({ error: 'unused' }) }
    expect(await refused({ ...c, shell }, 'import_asset', { id: 'agent.lift', link: 'deck', path: 'C:/m.glb' })).toMatch(/no link 'deck' \(it has: body\)/)
    expect(await refused({ ...c, shell }, 'import_asset', { id: 'agent.lift', link: 'body', path: 'C:/m.glb' })).toBe('unused')
  })

  it('import_asset makes a sim-ready .glb a new part when no part is named', async () => {
    // the tracked asset, its JSON chunk rewritten: the scene says it is sim-ready, its first node is a beam
    const source = new Uint8Array(readFileSync(new URL('../../../public/part-assets/929d5eae36c065f460ac5bb80c287977bcf7c7d5596680a56ab2946d483cdb32.glb', import.meta.url)))
    const json = parseGlb(source).json
    json.scenes[json.scene ?? 0].extras = { oip: { v: 1, name: 'Ready crate', description: 'A crate that says what it is.' } }
    json.nodes[json.scenes[json.scene ?? 0].nodes[0]].extras = { oip: { link: 'eye', beam: { range: 0.5 } } }
    const bytes = withGlbJson(source, json)
    const c = { ...ctx(), shell: { readModel: async () => ({ name: 'crate.glb', bytes }) } }
    const r = (await ok(c, 'import_asset', { path: 'C:/crate.glb' })) as { id: string; name: string; handles: { beams: string[] } }
    created.push(r.id)
    expect(r.name).toBe('Ready crate')
    expect(r.handles.beams).toEqual(['eye'])
    const pkg = getPackage(r.id)!
    expect(pkg.description).toBe('A crate that says what it is.')
    expect((pkg.geometry as { links: { name: string }[] }).links.map((l) => l.name)).toEqual(['body', 'eye'])
    // a plain model with no part named is refused, and one of the two names alone too
    const plain = { ...ctx(), shell: { readModel: async () => ({ name: 'm.glb', bytes: source }) } }
    expect(await refused(plain, 'import_asset', { path: 'C:/m.glb' })).toMatch(/not sim-ready/)
    expect(await refused(plain, 'import_asset', { id: 'agent.lift', path: 'C:/m.glb' })).toMatch(/give both id and link/)
  })

  it('import_asset refuses a .glb that is not a model, and changes nothing', async () => {
    const shell = { readModel: async () => ({ name: 'm.glb', bytes: new TextEncoder().encode('a text file renamed to .glb') }) }
    const c = { ...ctx(), shell }
    const before = getPackage('agent.lift')
    const steps = c.store.getEditHistory().events.length
    expect(await refused(c, 'import_asset', { id: 'agent.lift', link: 'body', path: 'C:/m.glb' })).toMatch(/m\.glb is not a model this importer can read/)
    expect(getPackage('agent.lift')).toBe(before)
    expect(c.store.getEditHistory().events.length).toBe(steps)
  })
})

describe('agent tools: the program by POU', () => {
  const PROGRAM = 'FUNCTION_BLOCK Lane\nVAR_INPUT\n  Go : BOOL;\nEND_VAR\nEND_FUNCTION_BLOCK\n\nPROGRAM Main\nVAR\n  Run : BOOL;\nEND_VAR\nRun := TRUE;\nEND_PROGRAM\n'

  it('lists, reads, replaces, adds and deletes one POU, each as one undo step', async () => {
    const c = ctx()
    await ok(c, 'set_program', { source: PROGRAM })
    expect(await ok(c, 'get_program', { pou: 'list' })).toEqual([
      { name: 'Lane', language: 'st', lines: 5 },
      { name: 'Main', language: 'st', lines: 6 },
    ])
    expect(await ok(c, 'get_program', { pou: 'main' })).toMatch(/^PROGRAM Main/)
    const edited = (await ok(c, 'set_program', { pou: 'Main', source: 'PROGRAM Main\nVAR\n  Run : BOOL;\nEND_VAR\nRun := FALSE;\nEND_PROGRAM' })) as { pous: string[]; problems: unknown[] }
    expect(edited).toEqual({ pous: ['Lane', 'Main'], problems: [] })
    expect(c.store.getState().stProgram).toMatch(/END_FUNCTION_BLOCK\n\nPROGRAM Main[\s\S]*Run := FALSE;/)
    expect(c.store.getEditHistory().events.at(-1)?.label).toBe('Agent: edit Main')
    await ok(c, 'set_program', { pou: 'Limits', source: 'TYPE\n  Level : INT;\nEND_TYPE', before: 'Lane' })
    expect(((await ok(c, 'get_program', { pou: 'list' })) as { name: string }[]).map((p) => p.name)).toEqual(['type', 'Lane', 'Main'])
    await ok(c, 'set_program', { pou: 'type', source: '' })
    expect(((await ok(c, 'get_program', { pou: 'list' })) as { name: string }[]).map((p) => p.name)).toEqual(['Lane', 'Main'])
    c.store.undo()
    expect(((await ok(c, 'get_program', { pou: 'list' })) as { name: string }[]).map((p) => p.name)).toEqual(['type', 'Lane', 'Main'])
    expect(await refused(c, 'get_program', { pou: 'Nope' })).toMatch(/the POUs are: type, Lane, Main/)
  })

  it('adds a new POU above the code outside every POU, where a declaration can go', async () => {
    const c = ctx()
    await ok(c, 'set_program', { source: 'VAR\n  Run : BOOL;\nEND_VAR\nRun := TRUE;\n' })
    const r = (await ok(c, 'set_program', { pou: 'Debounce', source: 'FUNCTION_BLOCK Debounce\nVAR_INPUT\n  In : BOOL;\nEND_VAR\nEND_FUNCTION_BLOCK' })) as { pous: string[]; problems: unknown[] }
    expect(r).toEqual({ pous: ['Debounce', 'program'], problems: [] })
  })

  it('places a compile error in its POU, and get_program checkSource keeps nothing', async () => {
    const c = ctx()
    await ok(c, 'set_program', { source: PROGRAM })
    const bad = (await ok(c, 'set_program', { pou: 'Main', source: 'PROGRAM Main\nVAR\n  Run : BOOL;\nEND_VAR\nRun := ;\nEND_PROGRAM' })) as { problems: Record<string, unknown>[] }
    expect(bad.problems.find((p) => p.severity === 'error')).toMatchObject({ pou: 'Main', pouLine: 5 })
    c.store.undo()
    const program = c.store.getState().stProgram
    const checked = (await ok(c, 'get_program', { checkSource: 'VAR\n  X : INT;\nEND_VAR\nX := ;\n' })) as { ok: boolean; problems: { line?: number }[] }
    expect(checked.ok).toBe(false)
    expect(checked.problems.some((p) => p.line === 4)).toBe(true)
    expect(c.store.getState().stProgram).toBe(program)
  })
})

describe('agent tools: scene groups, history and tests', () => {
  it('apply_edits duplicate copies a group by an offset, as one undo step', async () => {
    const c = ctx()
    const { id } = (await edit(c, { op: 'add', package: 'agent.lift', position: [0, 0, 0] })) as { id: string }
    const r = (await edit(c, { op: 'duplicate', ids: [id], offset: [0, 0, 3] })) as { copies: Record<string, string> }
    const copy = c.store.getState().scene.parts.find((p) => p.id === r.copies[id]) as SdkPart
    expect(copy.position).toEqual([0, 0, 3])
    expect(c.store.getEditHistory().events.at(-1)?.label).toBe('Agent: duplicate part')
    expect(await refusedEdit(c, { op: 'duplicate', ids: ['ghost'], offset: [1, 0, 0] })).toMatch(/no part "ghost"/)
  })

  it('apply_edits duplicate copies the attached controller instance with its ports in one agent undo step', async () => {
    const c = ctx()
    const { id } = await edit(c, { op: 'add', package: 'agent.lift', position: [0, 0, 0] }) as { id: string }
    const source = 'PROGRAM MoveLift\nVAR_OUTPUT Done : BOOL; END_VAR\nDone := TRUE;\nEND_PROGRAM'
    const program = { name: 'Lift', type: 'MoveLift', machineRoot: id, ports: [{ name: 'Control', signals: [{ name: 'Ready', variable: 'Done' }] }] }
    c.store.commitProgram('Attach lift', { source, controller: { tasks: [], programs: [program] } })
    const args = { op: 'duplicate', ids: [id], offset: [2, 0, 0] }
    expect(await refusedEdit(c, { ...args, tagSuffix: '_other' })).toMatch(/own PLC instance/)
    expect(await refusedEdit(c, { ...args, rename: { Done: 'Finished' } })).toMatch(/own PLC instance/)
    const { copies } = await edit(c, args) as { copies: Record<string, string> }
    expect(c.store.getState().controller?.programs).toEqual([program, { ...program, machineRoot: copies[id], name: 'Lift_2' }])
    expect(c.store.getState().stProgram).toBe(source)
    await ok(c, 'undo')
    expect(c.store.getState().scene.parts).toHaveLength(1)
    expect(c.store.getState().controller?.programs).toEqual([program])
  })

  it("undo takes back the agent's own step and refuses the user's", async () => {
    const c = ctx()
    await edit(c, { op: 'add', package: 'agent.lift', position: [0, 0, 0] })
    expect(await ok(c, 'undo')).toEqual({ undone: 'Agent: place Agent Lift' })
    expect(c.store.getState().scene.parts).toHaveLength(0)
    expect(await ok(c, 'undo', { redo: true })).toEqual({ redone: 'Agent: place Agent Lift' })
    const s = c.store.getState().scene
    c.store.commit('Move part', { ...s, parts: s.parts.map((p) => ({ ...p, position: [1, 0, 0] as [number, number, number] })) })
    expect(await refused(c, 'undo')).toMatch(/the user's \("Move part"\)/)
    expect(c.store.getState().scene.parts[0]?.position).toEqual([1, 0, 0])
  })

  it('manage_test delete drops a kept test by name', async () => {
    const c = ctx()
    await ok(c, 'manage_test', { action: 'save', spec: { name: 'runs', duration: 1, checks: [{ tag: 'Run', at: 1, equals: true }] } })
    expect(await ok(c, 'manage_test', { action: 'delete', name: 'runs' })).toEqual({ tests: [] })
    expect(await refused(c, 'manage_test', { action: 'delete', name: 'runs' })).toMatch(/no test named 'runs'/)
  })
})

describe('agent tools: seeing the scene', () => {
  it('capture_view needs the desktop shell', async () => {
    expect(await refused(ctx(), 'capture_view')).toMatch(/needs the desktop app/)
  })

  it('capture_view refuses while the user walks the scene, which owns the camera', async () => {
    const view = { pilotPose: () => ({ position: [0, 0, 0], yaw: 0 }), isVRPresenting: () => false }
    const c = { ...ctx({ view, plcFault: null } as unknown as AgentController), shell: { capture: async () => null } }
    expect(await refused(c, 'capture_view')).toMatch(/walking the scene/)
  })

  it("capture_view from 'window' takes the whole window and leaves the camera alone", async () => {
    vi.stubGlobal('window', { innerWidth: 1280, innerHeight: 720 })
    try {
      const rects: unknown[] = []
      // walking owns the camera, but a window picture never touches it
      const view = { pilotPose: () => ({ position: [0, 0, 0], yaw: 0 }), isVRPresenting: () => false }
      const shell = { capture: async (rect: unknown) => (rects.push(rect), { data: 'AA==', mimeType: 'image/jpeg' }) }
      const c = { ...ctx({ view, plcFault: null } as unknown as AgentController), shell }
      const r = (await ok(c, 'capture_view', { from: 'window' })) as unknown as AgentImageResult
      expect(rects).toEqual([{ x: 0, y: 0, width: 1280, height: 720 }])
      expect(r.images).toHaveLength(1)
      expect(await refused(c, 'capture_view', { from: 'window', parts: ['belt'] })).toMatch(/does not go with/)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('capture_view of a comment shows the view it was written from, then puts the camera and projection back', async () => {
    const set: string[] = []
    let pose = { px: 9, py: 9, pz: 9, tx: 0, ty: 0, tz: 0 }
    const view = {
      pilotPose: () => null,
      whenPartsRevealed: async () => {},
      cameraPose: () => ({ ...pose }),
      setCameraPose: (p: typeof pose) => { pose = { ...p } },
      projectionMode: () => 'perspective',
      projectionAuto: () => false,
      setProjection: (m: string) => set.push(m),
      heldParts: () => [],
      loadProjection: (m: string) => set.push(`back to ${m}`),
    }
    vi.stubGlobal('window', { innerWidth: 1280, innerHeight: 720 })
    vi.stubGlobal('document', { querySelector: () => null, querySelectorAll: () => [{ clientWidth: 8, clientHeight: 8, parentElement: null, getBoundingClientRect: () => ({ x: 0, y: 0, width: 8, height: 8 }) }] })
    vi.stubGlobal('requestAnimationFrame', (cb: () => void) => setTimeout(cb, 0))
    try {
      let seen: unknown = null
      const shell = { capture: async () => ((seen = { ...pose }), { data: 'AA==', mimeType: 'image/jpeg' }) }
      const c = { ...ctx({ view, plcFault: null } as unknown as AgentController), shell }
      await ok(c, 'write_comments', { operations: [{ op: 'add', text: 'gap', position: [1, 0, 1], view: { position: [4, 3, 2], target: [1, 0, 1], projection: 'orthographic' } }] })
      expect(await refused(c, 'capture_view', { comment: 1, from: 'top' })).toMatch(/does not go with/)
      await ok(c, 'capture_view', { comment: 1 })
      expect(seen).toEqual({ px: 4, py: 3, pz: 2, tx: 1, ty: 0, tz: 1 })
      expect(pose).toMatchObject({ px: 9, py: 9, pz: 9 })
      expect(set).toEqual(['orthographic', 'back to perspective'])
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("capture_view with time routes through recording.capture", async () => {
    vi.stubGlobal('window', { innerWidth: 1280, innerHeight: 720 })
    try {
      const capturedAt: number[] = []
      const recording = { capture: async (time: number, fn: () => Promise<unknown>) => (capturedAt.push(time), fn()) }
      const shell = { capture: async () => ({ data: 'AA==', mimeType: 'image/jpeg' }) }
      const c = { ...ctx({ recording, plcFault: null } as unknown as AgentController), shell }
      const r = (await ok(c, 'capture_view', { time: 2.5, from: 'window' })) as unknown as AgentImageResult
      expect(capturedAt).toEqual([2.5])
      expect(r.images).toHaveLength(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('get_cargo lists the last frame’s bodies with their tilt and heading, filtered to a box', async () => {
    const tipped = Math.SQRT1_2 // 90° about X
    const s = Math.sin(Math.PI / 8) // 45° about Y
    const frame = {
      count: 2,
      ids: new Uint32Array([7, 8]),
      positions: new Float32Array([1, 0.9, 0, 5, 0.1, 0]),
      quats: new Float32Array([0, s, 0, Math.cos(Math.PI / 8), tipped, 0, 0, tipped]),
      halfExtents: new Float32Array([0.2, 0.15, 0.2, 0.2, 0.15, 0.2]),
      colors: new Float32Array([1, 0, 0, 1, 1, 1]),
      kinds: new Uint8Array([CARGO_KIND_BOX, CARGO_KIND_BOX]),
      partIds: [null, 'box_3'],
      simTime: 12.5,
    } as unknown as BoxFrame
    const c = ctx({ lastFrame: frame, plcFault: null } as unknown as AgentController)
    expect(await ok(c, 'get_cargo')).toEqual({ running: false, count: 0, cargo: [] })
    c.store.setState({ running: true })
    const all = (await ok(c, 'get_cargo')) as { count: number; cargo: Record<string, unknown>[] }
    expect(all.count).toBe(2)
    expect(all.cargo[0]).toEqual({ id: 7, kind: 'box', position: [1, 0.9, 0], size: [0.4, 0.3, 0.4], color: '#ff0000', tiltDeg: 0, yawDeg: 45 })
    expect(all.cargo[1]).toMatchObject({ id: 8, tiltDeg: 90, yawDeg: 0, part: 'box_3' })
    const near = (await ok(c, 'get_cargo', { within: { min: [0, 0, -1], max: [2, 2, 1] } })) as { count: number }
    expect(near.count).toBe(1)
  })
})

describe('agent tools: checkSequence worker sandbox', () => {
  const { name, manifest, behavior, sequence } = oipScriptExample('cycle-counter')
  const pkg = buildPackage({ ...manifest, id: 'agent.worker', name }, behavior)

  afterEach(() => { vi.unstubAllGlobals() })

  it('routes a cloned draft through the project test worker and returns only a summary', async () => {
    const terminate = vi.fn()
    const scope = {
      onmessage: undefined as undefined | ((event: { data: PartSequenceAsk }) => void),
      postMessage: (_result: PartSequenceReply) => {},
    }
    vi.stubGlobal('self', scope)
    await import('../project/projectTests.worker')
    vi.stubGlobal('Worker', class {
      onmessage!: (event: { data: PartSequenceReply }) => void
      terminate = terminate
      postMessage(ask: PartSequenceAsk) {
        scope.postMessage = result => this.onmessage({ data: result })
        scope.onmessage!({ data: structuredClone(ask) })
      }
    })
    const reply = await checkSequence(pkg, sequence)
    expect(reply).toMatchObject({ steps: 66, checkpoints: sequence.length, failures: [], omitted: 0 })
    expect(reply).not.toHaveProperty('samples')
    expect(terminate).toHaveBeenCalledOnce()
  })

  it('terminates a failed worker and never retries part execution on the page', async () => {
    const terminate = vi.fn()
    vi.stubGlobal('Worker', class {
      onerror!: () => void
      terminate = terminate
      postMessage() { this.onerror() }
    })
    expect(await checkSequence(pkg, sequence)).toEqual({ failures: ['The worker running the part check stopped'] })
    expect(terminate).toHaveBeenCalledOnce()
    vi.stubGlobal('window', {})
    vi.stubGlobal('Worker', undefined)
    expect(await checkSequence(pkg, sequence)).toEqual({ failures: ['Could not start the part check worker'] })
  })
})

/** `glb` with its JSON chunk replaced by `json` (the binary chunk kept as it is). */
function withGlbJson(glb: Uint8Array, json: unknown): Uint8Array {
  const dv = new DataView(glb.buffer, glb.byteOffset, glb.byteLength)
  const jsonLen = dv.getUint32(12, true)
  const rest = glb.subarray(20 + jsonLen)
  const raw = new TextEncoder().encode(JSON.stringify(json))
  const text = new Uint8Array(Math.ceil(raw.length / 4) * 4).fill(0x20)
  text.set(raw)
  const out = new Uint8Array(20 + text.length + rest.length)
  const o = new DataView(out.buffer)
  out.set(glb.subarray(0, 12))
  o.setUint32(8, out.length, true)
  o.setUint32(12, text.length, true)
  o.setUint32(16, 0x4e4f534a, true)
  out.set(text, 20)
  out.set(rest, 20 + text.length)
  return out
}
