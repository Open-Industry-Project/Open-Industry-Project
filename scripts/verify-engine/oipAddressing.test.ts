import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { registerPackage, unregisterPackage } from '../../src/core/parts/partRegistry'
import { emptyProject } from '../../src/core/project/project'
import { folderFilesToProject, projectToFolderFiles } from '../../src/core/project/projectFolder'
import { createSdkPart } from '../../src/core/scene/scene'
import { assignIo, importIoList, ioListCsv, ioTargetFor } from '../../src/editor/program/ioAssign'
import { DEFAULT_EXTERNAL_PLC } from '../../src/editor/store/storePrefs'
import { buildPackage, type PackageManifest } from '../../src/sim/buildPackage'
import { runComponentTrial } from '../../src/sim/componentTrial'
import initContacts from '../../src/sim/contactModule'

it('OIP named I/O parity above the Modbus bit limit', async () => {
  const contacts = await initContacts()
  const { geometry }: PackageManifest = JSON.parse(readFileSync('examples/oip-script/array-io/manifest.json', 'utf8'))
  const pkg = buildPackage({ id: 'verify.named-bank', name: 'Named bank', geometry }, `oip Bank {
    input sense: [bool; 65537] = "Sense";
    input inhibit: bool = "Inhibit";
    output lamps: [bool; 65537] = "Lamps";
    for i in 0..len(sense) { write lamps[i] = sense[i] && !inhibit; }
  }`)
  const bank = createSdkPart(pkg, 'bank', [0, 1, 0])
  bank.params.sense = 'Drive'
  bank.params.lamps = 'Feedback'
  const project = emptyProject('Named signals')
  project.packages = [pkg]
  project.scene.parts.push(bank)
  const arrays = 'Drive, Feedback : ARRAY[0..65536] OF BOOL;'
  project.stProgram = `VAR ${arrays} Inhibit : BOOL; END_VAR\nDrive[65536] := NOT Feedback[65536];`
  const result = folderFilesToProject(projectToFolderFiles(project), {
    bakePart: (manifest, behavior) => ({ package: buildPackage(JSON.parse(manifest), behavior) }),
  })
  if (!result.ok) throw Error(result.errors.join('\n'))
  const { scene, packages, stProgram } = result.project
  expect(stProgram).toBe(project.stProgram)
  const saved = packages![0]!
  const placed = scene.parts[0]!
  if (placed.type !== 'part') throw Error('Missing named bank')
  expect(placed.params).toEqual(bank.params)
  registerPackage(saved)
  try {
    const poll = { ...DEFAULT_EXTERNAL_PLC, mode: 'poll' as const, inputBase: 3, outputBase: 5 }
    for (const settings of [DEFAULT_EXTERNAL_PLC, poll]) {
      const target = ioTargetFor(settings)
      const edit = assignIo(scene, stProgram!, target)
      const address = settings.mode === 'poll' ? '%QX10.0' : '%QX0.0'
      expect(edit.report.assigned).toEqual([{ name: 'Inhibit', address, parts: 1 }])
      expect(edit.report.skipped.map(s => s.name)).toEqual(['Drive', 'Feedback'])
      expect(edit.source).toContain(arrays)
      expect(edit.scene!.parts[0]).toMatchObject({ params: { ...bank.params, inhibit: address } })
      const csv = ioListCsv(edit.scene!, edit.source, '', settings)
      expect(csv).not.toMatch(/Drive|Feedback/)
      const back = importIoList(edit.scene!, edit.source, csv, target)
      expect(back.report.assigned).toEqual(edit.report.assigned)
      expect(back.report.skipped).toEqual([])
      expect(back.source).toBe(edit.source)
      expect(back.scene).toBeNull()
    }

    // A 16-bit index would alias the last element to the first.
    const trial = runComponentTrial(contacts, saved, [
      { params: placed.params, inputs: { 'Drive[65536]': true }, expect: { 'tags.Feedback[65536]': true, 'tags.Feedback[0]': false } },
      { inputs: { 'Drive[65536]': false, 'Drive[0]': true }, expect: { 'tags.Feedback[65536]': false, 'tags.Feedback[0]': true } },
    ], 'summary')
    expect(trial.failures).toEqual([])
    expect(trial.checks).toBe(4)
  } finally {
    unregisterPackage(saved.id)
  }
})
