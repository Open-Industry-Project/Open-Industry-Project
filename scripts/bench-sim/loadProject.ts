import { readFileSync, statSync } from 'node:fs'
import { registerPackage, setBuiltInPackages } from '../../src/core/parts/partRegistry'
import type { PackageManifest } from '../../src/core/parts/partPackage'
import type { ProjectJSON } from '../../src/core/project/project'
import { isZipData, oipBytesToProject } from '../../src/core/project/projectArchive'
import { folderFilesToProject } from '../../src/core/project/projectFolder'
import { bundledPackagesFromData } from '../../src/editor/parts/bundledPackageData'
import { formatPartDiagnostics, validatePart } from '../../src/sim/validatePart'
// @ts-expect-error The desktop folder reader is shared with the JavaScript CLIs.
import { readProjectFolder } from '../lib/projectFolderFiles.mjs'

/** A project's own part folders, built the way scripts/test-project.mjs builds them (validatePart is the app's bake). */
function bakePart(manifestJson: string, behaviorJs: string): { package: NonNullable<ReturnType<typeof validatePart>['package']> } | { error: string } {
  let manifest: PackageManifest
  try {
    manifest = JSON.parse(manifestJson)
  } catch {
    return { error: 'manifest.json is not valid JSON' }
  }
  const r = validatePart(manifest, behaviorJs)
  return r.ok && r.package ? { package: r.package } : { error: formatPartDiagnostics(r.diagnostics) }
}

export async function loadProject(target: string, builtIns = bundledPackagesFromData()): Promise<ProjectJSON> {
  // the app's built-ins, declared before the project is read: format 3 names them by id and keeps no copy
  // (core/project/project.ts), and they are the live copy of their ids, as in the app (bundledExamples.ts)
  for (const pkg of builtIns) registerPackage(pkg, true)
  setBuiltInPackages(builtIns)
  const result = statSync(target).isDirectory()
    ? folderFilesToProject(readProjectFolder(target), { bakePart })
    : isZipData(readFileSync(target))
      ? await oipBytesToProject(readFileSync(target))
      : folderFilesToProject([{ path: 'project.json', contents: readFileSync(target, 'utf8') }])
  if (!result.ok) throw new Error(`the project does not load: ${result.errors.join('; ')}`)
  if (result.project.module) throw new Error('this project runs a compiled program, which bench-sim does not run')
  return result.project
}
