// Editing a project folder's PLC program, wiring and machine layout together. The folder is read
// the way the app reads it (loadProject: the built-ins declared, the
// project's own part library registered), the edit is made on the ProjectJSON in memory, and the folder codec
// (core/project/projectFolder.ts projectToFolderFiles, split one file per POU as the app splits it) writes it back.
// Only the program files, the scene and project.json's program keys (program, stScanMs, controller) are written, and of
// those only what changed. project.json is patched, not regenerated, so its part paths and everything else in it stay
// as they are; part folders, tests and AGENTS.md are never touched (the app rewrites AGENTS.md on its next save).
//
//   const proj = await openProgramProject(vite, folder)   // throws an Error with `exit` like openProjectForEdit
//   proj.project                                          // core ProjectJSON
//   proj.write(nextProject)                               // -> the paths written or removed

import { existsSync, renameSync, unlinkSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { declareBuiltIns } from './builtIns.mjs'
import { deviceFileWriter, readProjectFolder } from './projectFolderFiles.mjs'
import { loadProject } from './projectLibrary.mjs'

export async function openProgramProject(vite, folder) {
  if (!existsSync(join(folder, 'project.json'))) throw Object.assign(new Error(`${folder} has no project.json`), { exit: 2 })
  await declareBuiltIns(vite)
  const loaded = await loadProject(vite, folder)
  if (loaded.errors) throw Object.assign(new Error(`${folder} does not load:\n  ${loaded.errors.join('\n  ')}`), { exit: 1 })
  const { projectToFolderFiles } = await vite.ssrLoadModule('/src/core/project/projectFolder.ts')
  const { COMMENT_PROJECT_VERSION, PARAMETER_PROJECT_VERSION, PROGRAMS_FROM_ONE_VERSION, programRowsMovedUp, projectToScene } = await vite.ssrLoadModule('/src/core/project/project.ts')
  const { programFiles } = await vite.ssrLoadModule('/src/plc/programFiles.ts')
  const before = new Map(readProjectFolder(folder).map((f) => [f.path, f.contents]))
  const manifest = JSON.parse(before.get('project.json'))
  const writeDevices = await deviceFileWriter(vite, folder, manifest, loaded.project)
  const sceneFile = manifest.scene

  // Loading fills in each part's params (defaults, names), so the loaded scene is not the file. The scene file is
  // patched with just the changed params and poses so omitted defaults stay omitted.
  const patchedScene = (scene, migrateRows) => {
    const raw = JSON.parse(before.get(sceneFile))
    if (migrateRows) raw.parts = programRowsMovedUp(raw.parts, projectToScene(loaded.project).scene.packages ?? [])
    const was = new Map(loaded.project.scene.parts.map((p) => [p.id, p]))
    const targets = new Map(raw.parts.map((p) => [p.id, p]))
    for (const part of scene.parts) {
      const old = was.get(part.id)
      if (!old || old === part) continue
      const target = targets.get(part.id)
      if (!target) continue
      for (const key of ['position', 'rotationX', 'rotationY', 'rotationZ']) {
        if (old[key] !== part[key]) target[key] = part[key]
      }
      for (const [key, value] of Object.entries(part.params ?? {})) {
        if (old.params?.[key] !== value) (target.params ??= {})[key] = value
      }
    }
    return JSON.stringify(raw, null, 2) + '\n'
  }

  const write = (next) => {
    const files = new Map(projectToFolderFiles(next, { splitProgram: programFiles }).map((f) => [f.path, f.contents]))
    const coded = JSON.parse(files.get('project.json'))
    const patched = { ...manifest }
    if (manifest.controller?.devices?.length || coded.controller?.devices?.length ||
      manifest.version === PARAMETER_PROJECT_VERSION || coded.version === PARAMETER_PROJECT_VERSION ||
      coded.version === COMMENT_PROJECT_VERSION) {
      patched.version = coded.version
      delete patched.stProgram
    }
    const migrateRows = manifest.version < PROGRAMS_FROM_ONE_VERSION && patched.version >= PROGRAMS_FROM_ONE_VERSION
    for (const key of ['program', 'stScanMs', 'controller']) {
      if (coded[key] === undefined) delete patched[key]
      else patched[key] = coded[key]
    }
    const out = new Map([
      ...(migrateRows || next.scene !== loaded.project.scene ? [[sceneFile, patchedScene(next.scene, migrateRows)]] : []),
      ...[...files].filter(([path]) => path.startsWith('plc/') && !path.startsWith('plc/devices/')),
    ])
    const written = []
    // A file whose name differs from one on disk only in case (POU Main written over plc/main.st) is renamed
    // first. On Windows and macOS a write would keep the old case and the manifest would name a file the
    // folder reader does not find, and the removal below would then delete the file just written.
    const onDisk = new Map([...before.keys()].map((path) => [path.toLowerCase(), path]))
    for (const path of out.keys()) {
      const was = onDisk.get(path.toLowerCase())
      if (was === undefined || was === path || before.has(path)) continue
      const from = join(folder, ...was.split('/'))
      const step = `${from}.oip-case`
      renameSync(from, step)
      renameSync(step, join(folder, ...path.split('/')))
      before.set(path, before.get(was))
      before.delete(was)
      written.push(`${path} (renamed from ${was})`)
    }
    const kept = new Set([...out.keys()].map((path) => path.toLowerCase()))
    for (const [path, contents] of out) {
      if (before.get(path) === contents) continue
      const target = join(folder, ...path.split('/'))
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, contents)
      written.push(path)
    }
    writeDevices(next.controller, controller => {
      if (coded.controller) patched.controller = controller
      const contents = JSON.stringify(patched, null, 2) + '\n'
      if (before.get('project.json') === contents) return
      writeFileSync(join(folder, 'project.json'), contents)
      written.push('project.json')
    }, written)
    // a program file the old manifest listed and the new one does not
    const obsolete = manifest.program ?? (manifest.stProgram === 'program.st' && !patched.stProgram ? ['program.st'] : [])
    for (const path of obsolete) {
      if (kept.has(path.toLowerCase()) || !before.has(path)) continue
      unlinkSync(join(folder, ...path.split('/')))
      written.push(`${path} (removed)`)
    }
    return written
  }
  return { project: loaded.project, write }
}
