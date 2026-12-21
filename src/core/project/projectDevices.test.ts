import { describe, expect, it } from 'vitest'
import type { PlcDevice } from '../controller'
import { serializeScene, validateScene } from '../scene/scene'
import { agreedBaseline, diskAfter, layoutBaseline, planFolderSync } from './folderSync'
import { DEVICE_PROJECT_VERSION, emptyProject, PROJECT_VERSION, projectToScene, sceneToProject, serializeProject, validateProject, type ProjectJSON } from './project'
import { oipBytesToProject, projectToOipBytes } from './projectArchive'
import { folderFilesToProject, projectToFolderFiles, unreferencedProjectFiles, type ProjectFolderFile } from './projectFolder'

const feeder = 'plc/devices/Feeder'
const config = `${feeder}/controller.json`
const main = `${feeder}/Main.st`
const device = (name: string, scanMs = 10): PlcDevice => ({
  name, source: `PROGRAM Main\n(* ${name} *)\nEND_PROGRAM\n`, scanMs,
  tasks: [{ name: 'Scan', intervalMs: scanMs, priority: 0 }],
  programs: [{ name: 'Unit', type: 'Main', task: 'Scan' }],
})
const line = (devices = [device('Feeder'), device('Sorter', 25)], stProgram = ''): ProjectJSON => ({
  ...emptyProject('Line'), stProgram, stScanMs: 50, controller: { tasks: [], programs: [], devices },
})
const opts = { splitProgram: (text: string) => [{ name: 'Main.st', text }] }
const file = (files: ProjectFolderFile[], path: string) => files.find(f => f.path === path)!
const read = (files: ProjectFolderFile[], path: string) => JSON.parse(file(files, path).contents as string)

describe('program files for independent PLC devices', () => {
  it('keeps local names separate from one another and from the line PLC in every representation', async () => {
    const project = line(undefined, 'PROGRAM Main\nEND_PROGRAM\n')
    project.controller!.programs.push({ name: 'Feed', type: 'Main', machineRoot: 'feed-root', machinePlc: 'Feeder' })
    project.controller!.devices![0]!.programs[0]!.binding = 'Feed'
    const files = projectToFolderFiles(project, opts)
    const doc = JSON.parse(serializeProject(project))
    expect(doc.version).toBe(DEVICE_PROJECT_VERSION)
    expect(read(files, 'project.json')).toMatchObject({
      version: DEVICE_PROJECT_VERSION, program: ['plc/Main.st'],
      controller: { devices: [config, 'plc/devices/Sorter/controller.json'] },
    })
    expect(read(files, config)).toMatchObject({ name: 'Feeder', scanMs: 10, program: [main] })
    expect(read(files, config)).not.toHaveProperty('source')
    expect(file(files, main).contents).toContain('Feeder')
    expect(file(files, 'plc/devices/Sorter/Main.st').contents).toContain('Sorter')
    expect(unreferencedProjectFiles(files)).toEqual([])
    for (const r of [validateProject(doc), folderFilesToProject(files), await oipBytesToProject(await projectToOipBytes(project, opts))]) {
      expect(r.ok && r.project).toEqual(project)
    }
  })

  it('preserves an empty line PLC and half-written or empty device sources across all save paths', () => {
    for (const source of ['', '  PROGRAM Main\r\n VAR x : ', 'PROGRAM Main\nEND_PROGRAM\n\nPROGRAM']) {
      const project = line([{ ...device('Feeder'), source }])
      const files = projectToFolderFiles(project, { splitProgram: () => [{ name: 'Main.st', text: 'PROGRAM Main\nEND_PROGRAM\n' }] })
      expect(read(files, 'project.json')).not.toHaveProperty('program')
      const r = folderFilesToProject(files)
      expect(r.ok && r.project).toEqual(project)
      expect(r.ok && r.repairs).toBeUndefined()
      const scene = projectToScene(project)
      const restored = validateScene(JSON.parse(serializeScene(scene.scene, '', scene.stScanMs, undefined, scene.controller)))
      expect(restored.ok && restored.controller).toEqual(project.controller)
      expect(sceneToProject(scene.scene, '', project.name, scene.stScanMs, scene.controller)).toEqual(project)
    }
    expect(read(projectToFolderFiles(emptyProject()), 'project.json').version).toBe(PROJECT_VERSION)
  })

  it('reads device files in configuration order and rewrites a changed split, leaving unlisted files alone', () => {
    const project = line([device('Feeder')])
    const disk = projectToFolderFiles(project, opts)
    file(disk, config).contents = JSON.stringify({ ...read(disk, config), program: [`${feeder}/Block.ld`, main] })
    disk.push({ path: `${feeder}/Block.ld`, contents: '(* ladder *)\n' }, { path: `${feeder}/Extra.st`, contents: 'draft' })
    expect(unreferencedProjectFiles(disk)).toEqual([`${feeder}/Extra.st`])
    const loaded = folderFilesToProject(disk)
    if (!loaded.ok) throw new Error(loaded.errors.join())
    expect(loaded.project.controller!.devices![0]!.source).toBe(`(* ladder *)\n\n${device('Feeder').source}`)
    const mine = projectToFolderFiles(loaded.project, opts)
    const baseline = layoutBaseline(agreedBaseline(mine, disk), mine, disk)!
    const plan = planFolderSync(baseline, mine, disk)
    expect(plan.remove).toEqual([`${feeder}/Block.ld`])
    const updated = diskAfter(disk, plan)
    expect(folderFilesToProject(updated)).toEqual(loaded)
    const remove = planFolderSync(agreedBaseline(mine, updated), projectToFolderFiles(emptyProject()), updated)
    expect(remove.remove).toEqual([main, config].sort())
  })

  it('escapes Windows device names and never emits an unsafe splitter path', () => {
    const project = line([device('CON'), device('Lpt1'), device('CON_')])
    const files = projectToFolderFiles(project, { splitProgram: text => [{ name: 'Nul.more.st', text }] })
    expect(files.map(f => f.path)).toContain('plc/devices/CON-/program.st')
    expect(files.map(f => f.path)).toContain('plc/devices/Lpt1-/program.st')
    const r = folderFilesToProject(files)
    expect(r.ok && r.project).toEqual(project)
    expect(() => projectToFolderFiles(line([device('../bad')]))).toThrow()
    expect(() => projectToFolderFiles(line([device('Line'), device('line')]))).toThrow()
  })

  it('rejects missing, repeated, foreign and unsafe file references before they can be used', () => {
    for (const path of ['../Main.st', 'C:/x.st', 'plc/devices/Sorter/Main.st', `${feeder}/AUX.st`, `${feeder}/../Main.st`, `${feeder}/ghost.st`, main]) {
      const files = projectToFolderFiles(line(), opts)
      file(files, config).contents = JSON.stringify({ ...read(files, config), program: [main, path] })
      expect(folderFilesToProject(files).ok, path).toBe(false)
    }
    for (const path of ['../controller.json', 'plc/devices/NUL/controller.json', 'plc/devices/Bad/controller.json', config]) {
      const files = projectToFolderFiles(line(), opts)
      const manifest = read(files, 'project.json')
      manifest.controller.devices.push(path)
      file(files, 'project.json').contents = JSON.stringify(manifest)
      expect(folderFilesToProject(files).ok, path).toBe(false)
    }
  })
})
