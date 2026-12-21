import { readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { registerPackage, setBuiltInPackages } from '../../src/core/parts/partRegistry'
import type { ProjectJSON } from '../../src/core/project/project'
import type { ProjectFolderFile } from '../../src/core/project/projectFolder'
import { bundledPackagesFromData } from '../../src/editor/parts/bundledPackageData'
import { readProjectData } from '../../src/sim/projectData'

export async function loadProject(target: string, builtIns = bundledPackagesFromData()): Promise<ProjectJSON> {
  if (!statSync(target).isDirectory()) return loadProjectData(readFileSync(target), builtIns)
  // Keep the desktop reader's CommonJS dependency in Node. Vite evaluates local sources as ESM.
  const { readProjectFolder } = createRequire(import.meta.url)('../lib/projectFolderFiles.mjs')
  return loadProjectData(readProjectFolder(target), builtIns)
}

/** A sweep reads the files once so every worker sees the same project even during an edit. */
export async function loadProjectData(data: ProjectFolderFile[] | Uint8Array, builtIns = bundledPackagesFromData()): Promise<ProjectJSON> {
  // the app's built-ins, declared before the project is read: format 3 names them by id and keeps no copy
  // (core/project/project.ts), and they are the live copy of their ids, as in the app (bundledExamples.ts)
  for (const pkg of builtIns) registerPackage(pkg, true)
  setBuiltInPackages(builtIns)
  const result = await readProjectData(data)
  if (!result.ok) throw new Error(`the project does not load: ${result.errors.join('; ')}`)
  if (result.project.module) throw new Error('this command does not run external controller modules')
  return result.project
}
