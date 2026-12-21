// A project folder's files in the codec's {path, contents} form, read by scripts/lib/projectFolderIo.cjs.
// A static import also includes the walk in the standalone project-test bundle.
import projectFolderIo from './projectFolderIo.cjs'
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

/** Every project file under `root` (throws when the folder itself is gone). */
export const readProjectFolder = projectFolderIo.readProjectFolder

/** The wiring and layout checks accept the same folder, archive, JSON project or standalone scene. */
export async function readProjectForCheck(vite, target, folder) {
  const { folderFilesToProject } = await vite.ssrLoadModule('/src/core/project/projectFolder.ts')
  const { isZipData, oipBytesToProject } = await vite.ssrLoadModule('/src/core/project/projectArchive.ts')
  const { validateProject } = await vite.ssrLoadModule('/src/core/project/project.ts')
  const { validateScene } = await vite.ssrLoadModule('/src/core/scene/scene.ts')
  const { validatePart, formatPartDiagnostics } = await vite.ssrLoadModule('/src/sim/validatePart.ts')
  const bakePart = (manifestJson, behaviorJs) => {
    let manifest
    try {
      manifest = JSON.parse(manifestJson)
    } catch {
      return { error: 'manifest.json is not valid JSON' }
    }
    const result = validatePart(manifest, behaviorJs)
    return result.ok && result.package ? { package: result.package } : { error: formatPartDiagnostics(result.diagnostics) }
  }
  if (folder) return folderFilesToProject(readProjectFolder(target), { bakePart })
  const bytes = readFileSync(target)
  if (isZipData(bytes)) return oipBytesToProject(new Uint8Array(bytes), { bakePart })
  let data
  try {
    data = JSON.parse(bytes.toString('utf8'))
  } catch {
    return { ok: false, errors: [`${target} is not valid JSON`] }
  }
  if (!Array.isArray(data?.parts) || data.scenes || data.scene !== undefined) return validateProject(data)
  const scene = validateScene(data)
  return scene.ok ? { ok: true, project: { name: '(standalone scene)', ...scene, packages: [] } } : scene
}

/** Edit a folder's PLCs alongside its manifest. Keep an unchanged PLC's original file layout, including
 *  hand-authored names. Only files listed by its validated configuration can become obsolete. */
export async function deviceFileWriter(vite, folder, manifest, loaded) {
  const { deviceFolderFiles, devicePrograms } = await vite.ssrLoadModule('/src/core/project/projectFolder.ts')
  const { programFiles } = await vite.ssrLoadModule('/src/plc/programFiles.ts')
  const disk = manifest.controller?.devices?.length ? readProjectFolder(folder) : []
  const before = new Map(disk.map(f => [f.path, f.contents]))
  const errors = []
  const entries = devicePrograms(manifest.controller, disk, errors)
  if (errors.length) throw new Error(errors.join('\n'))
  const original = new Map(loaded.controller?.devices?.map((d, i) => [d.name, { ...entries[i], snapshot: JSON.stringify(d) }]))
  return (controller, save, written = []) => {
    if (!controller?.devices?.length && !original.size) return save(controller)
    const { devices = [], ...outer } = controller ?? {}
    const kept = new Set()
    const refs = devices.map(device => {
      const old = original.get(device.name)
      if (old?.snapshot === JSON.stringify(device)) {
        for (const path of [old.path, ...old.program]) kept.add(path.toLowerCase())
        return old.path
      }
      // A task or binding edit leaves the existing POU files and their order alone.
      const split = old?.device.source === device.source
        ? () => old.program.map(path => ({ name: basename(path), text: before.get(path) }))
        : programFiles
      const { files, refs } = deviceFolderFiles([device], split)
      for (const { path, contents } of files) {
        kept.add(path.toLowerCase())
        if (before.get(path) === contents) continue
        const target = join(folder, path)
        mkdirSync(dirname(target), { recursive: true })
        writeFileSync(target, contents)
        written.push(path)
      }
      return refs[0]
    })
    save(controller ? { ...outer, ...(refs.length ? { devices: refs } : {}) } : controller)
    for (const entry of entries) {
      for (const path of [entry.path, ...entry.program]) {
        if (kept.has(path.toLowerCase())) continue
        unlinkSync(join(folder, path))
        written.push(`${path} (removed)`)
      }
    }
  }
}
