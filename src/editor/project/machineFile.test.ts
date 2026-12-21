import { describe, expect, it } from 'vitest'
import { partFingerprint, withOrigin } from '../../core/parts/partOrigin'
import { getPackage } from '../../core/parts/partRegistry'
import type { PartPackage } from '../../core/parts/partPackage'
import { isZipData, oipBytesToProject, projectToOipBytes } from '../../core/project/projectArchive'
import { trimForExport } from '../../core/project/project'
import type { MachineParameter } from '../../core/scene/machineParameters'
import { createPart } from '../../core/scene/scene'
import type { PartInstance } from '../../core/types'
import { buildPackage } from '../../sim/buildPackage'
import { bakePart } from '../parts/bakePart'
import { bundledPartById } from '../parts/bundledExamples'
import { readMachineFile, writeMachineArchive, writeMachineFile } from './machineFile'

const source = 'PROGRAM Feed\nVAR_OUTPUT Run : BOOL; END_VAR\nRun := TRUE;\nEND_PROGRAM\n'
const group = createPart('group', 'cell', [2, 0, 0])
const parts: PartInstance[] = [
  {
    type: 'part', id: 'feed', packageId: 'test.feeder', parent: group.id,
    position: [2, 1, 0], rotationY: 0, params: { product: 'test.cup', runTag: 'F1.Run' },
  },
  group,
]

function fixture(id: string, params = ''): PartPackage {
  return buildPackage({
    id, name: id,
    geometry: {
      kind: 'rig', joints: [], bounds: { length: 1, width: 1, top: 1, bottom: 0 },
      links: [{ name: 'body', shape: { kind: 'box', size: [1, 1, 1] }, offset: [0, 0.5, 0] }],
    },
  }, `definePart({ params: { ${params} }, step() {} })`)
}

const feeder = fixture('test.feeder', `
  product: { type: 'string', product: true, default: 'test.box', label: 'Product' },
  runTag: { type: 'tag', dir: 'in', stType: 'BOOL', default: '', label: 'Run' },
`)
const box = fixture('test.box')
const cup: PartPackage = { ...fixture('test.cup'), assets: [{ id: 'image', mime: 'image/png', data: 'AAECAw==' }] }
const unused = fixture('test.unused')
const write = () => writeMachineFile(parts, [unused, feeder, box, cup], source, 'Feed', 'F1', 25)

describe('machine files', () => {
  it('keeps the project copy of a built-in on a single-part machine', async () => {
    const { manifest, behavior } = bundledPartById('oip.belt-conveyor')!
    const built = buildPackage(manifest, behavior)
    const belt = withOrigin(built, 'app', partFingerprint(built))
    const part: PartInstance = {
      type: 'part', id: 'belt', packageId: belt.id, position: [0, 1, 0], rotationY: 0, params: { runTag: 'F1.Run' },
    }
    const back = await readMachineFile(await writeMachineFile([part], [belt], source, 'Feed', 'F1', 25))
    expect(back.parts[0]).toMatchObject(part)
    expect(back.root).toBe('belt')
    expect(partFingerprint(back.library[0]!)).toBe(partFingerprint(belt))
    expect(back.library[0]!.origin).toEqual(belt.origin)
  })

  it('opens as a standalone project and keeps internal wiring, product dependencies and assets', async () => {
    const bytes = await write()
    expect(isZipData(bytes)).toBe(true)
    const back = await readMachineFile(bytes)
    expect(back).toMatchObject({ parts, root: 'cell', source, type: 'Feed', instance: 'F1', intervalMs: 25 })
    expect(back.library.map((p) => p.id).sort()).toEqual(['test.box', 'test.cup', 'test.feeder'])
    expect(back.library.find((p) => p.id === cup.id)?.assets).toEqual(cup.assets)
    expect(getPackage(feeder.id)).toBeUndefined()
    const standalone = await oipBytesToProject(bytes, { bakePart })
    expect(standalone).toMatchObject({ ok: true, project: {
      stProgram: source, stScanMs: 25,
      controller: { programs: [{ name: 'F1', type: 'Feed', task: 'MainTask', machineRoot: 'cell' }] },
    } })
  })

  it('refuses a missing transitive dependency or an unrelated second root on export', async () => {
    await expect(writeMachineFile(parts, [feeder, cup], source, 'Feed', 'F1', 25)).rejects.toThrow('test.box')
    await expect(writeMachineFile([...parts, { ...group, id: 'other' }], [], source, 'Feed', 'F1', 25)).rejects.toThrow(/root/)
  })

  it('retains every selectable product and rejects parameter targets outside the machine', async () => {
    const product: MachineParameter = {
      name: 'Product', kind: 'product', value: cup.id, default: box.id, choices: [box.id, cup.id, unused.id],
      targets: [{ kind: 'part', part: 'feed', key: 'product' }],
    }
    const library = [box, cup, feeder, unused]
    const bytes = await writeMachineFile(parts, library, source, 'Feed', 'F1', 25, undefined, [product])
    const archive = await readMachineFile(bytes)
    expect(archive.parameters).toEqual([product])
    expect(archive.library.map(p => p.id).sort()).toEqual(library.map(p => p.id).sort())
    const loaded = await oipBytesToProject(bytes, { bakePart })
    if (!loaded.ok) throw new Error(loaded.errors.join('\n'))
    expect(trimForExport(loaded.project, { unusedParts: true }).packages).toHaveLength(4)
    await expect(writeMachineFile(parts, [box, cup, feeder], source, 'Feed', 'F1', 25, undefined, [product]))
      .rejects.toThrow('test.unused')
    const foreign: MachineParameter = { ...product, targets: [{ kind: 'part', part: 'external', key: 'product' }] }
    await expect(writeMachineFile(parts, library, source, 'Feed', 'F1', 25, undefined, [foreign])).rejects.toThrow('external')
    const table = loaded.project.controller!
    const controller = { ...table, programs: [{ ...table.programs[0]!, parameters: [foreign] }] }
    const invalid = await projectToOipBytes({ ...loaded.project, controller })
    await expect(readMachineFile(invalid)).rejects.toThrow('external')
  })

  it('keeps the PLC source private and rejects unrelated PLCs and invalid bindings', async () => {
    const tasks = [{ name: 'MainTask', intervalMs: 10, priority: 0 }]
    const programs = [{ name: 'F1', type: 'Feed', task: 'MainTask', machineRoot: 'cell', machinePlc: 'Feeder' }]
    const device = { name: 'Feeder', source, scanMs: 10, tasks, programs: [{ name: 'Main', binding: 'F1', type: 'Feed', task: 'MainTask' }] }
    const save = (devices: typeof device[], extra = '') => writeMachineArchive([group], [], extra, 'Cell', { tasks, programs, devices })
    const bytes = await save([device])
    expect(await readMachineFile(bytes)).toMatchObject({ source: '', controller: { devices: [device] } })
    const { unzipSync } = await import('fflate')
    const files = Object.keys(unzipSync(bytes)).filter((p) => p.endsWith('.st'))
    expect(files).toEqual(['plc/devices/Feeder/Feed.st'])
    await expect(save([device], source)).rejects.toThrow(/program instance/)
    await expect(save([device, { ...device, name: 'Other', programs: [] }])).rejects.toThrow(/only the machine/)
    await expect(save([{ ...device, tasks: [] }])).rejects.toThrow(/periodic task/)
    await expect(save([{ ...device, programs: [] }])).rejects.toThrow(/bound to F1/)
  })

  it('checks the hashes of shared assets and validates the part behavior', async () => {
    const { strToU8, unzipSync, zipSync } = await import('fflate')
    const entries = unzipSync(await write())
    const image = Object.keys(entries).find((key) => key.startsWith('parts/test.cup/assets/'))!
    await expect(readMachineFile(zipSync({ ...entries, [image]: new Uint8Array([2]) }))).rejects.toThrow(/SHA-256/)
    const broken = zipSync({ ...entries, 'parts/test.feeder/behavior.js': strToU8('definePart(') })
    await expect(readMachineFile(broken)).rejects.toThrow(/test.feeder/)
    expect(getPackage(feeder.id)).toBeUndefined()
  })

  it('rejects a corrupt archive and a project with missing, extra or misattached content', async () => {
    await expect(readMachineFile(new Uint8Array([1, 2]))).rejects.toThrow(/archive/)
    const decoded = await oipBytesToProject(await write(), { bakePart })
    if (!decoded.ok) throw new Error(decoded.errors.join('\n'))
    const { project } = decoded
    const controller = project.controller!
    const program = controller.programs[0]!
    for (const programs of [[], [{ ...program, machineRoot: 'feed' }], [program, { ...program, name: 'F2', machineRoot: 'feed' }]]) {
      const bytes = await projectToOipBytes({ ...project, controller: { ...controller, programs } })
      await expect(readMachineFile(bytes)).rejects.toThrow(/program instance/)
    }
    const extra = await projectToOipBytes({ ...project, packages: [...project.packages!, unused] })
    await expect(readMachineFile(extra)).rejects.toThrow(/only the machine/)
    const linked = await projectToOipBytes({ ...project, controller: {
      ...controller, links: [{ from: 'F1.Run', to: 'Other.Start' }],
    } })
    await expect(readMachineFile(linked)).rejects.toThrow(/only the machine/)
    const incomplete = await projectToOipBytes({ ...project, packages: [feeder, box] })
    await expect(readMachineFile(incomplete)).rejects.toThrow('test.cup')
  })
})
