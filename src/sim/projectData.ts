import { isZipData, oipBytesToProject } from '../core/project/projectArchive'
import { validateProject } from '../core/project/project'
import { folderFilesToProject, prepareFolderScripts, type ProjectFolderFile } from '../core/project/projectFolder'
import type { PackageManifest } from '../core/parts/partPackage'
import type { PartBaker } from '../core/project/projectFolder'
import { legacyJsCompatReady, prepareLegacyJsCompat } from './legacyJsCompat'
import { formatPartDiagnostics, validatePart } from './validatePart'

/** Load legacy JS part support only when a project folder contains a behavior.js file. */
export function prepareFolderLegacyJs(files: readonly ProjectFolderFile[]): Promise<void> | undefined {
  if (!legacyJsCompatReady() && files.some((f) => /^parts\/[^/]+\/behavior\.js$/.test(f.path))) {
    return prepareLegacyJsCompat().then(() => {})
  }
}

export const bakePart: PartBaker = (manifestJson, behaviorJs) => {
  let manifest: PackageManifest
  try {
    manifest = JSON.parse(manifestJson) as PackageManifest
  } catch {
    return { error: 'manifest.json is not valid JSON' }
  }
  const result = validatePart(manifest, behaviorJs)
  return result.ok && result.package ? { package: result.package } : { error: formatPartDiagnostics(result.diagnostics) }
}

/** The host reads bytes or enumerates the folder. All hosts use the same
 * package compiler and project migrations before opening a session. */
export async function readProjectData(data: readonly ProjectFolderFile[] | Uint8Array) {
  if (data instanceof Uint8Array) {
    if (isZipData(data)) return oipBytesToProject(data, { bakePart, prepareParts: prepareFolderLegacyJs })
    let project: unknown
    try {
      project = JSON.parse(new TextDecoder().decode(data))
    } catch {
      return { ok: false as const, errors: ['Project file is not valid JSON'] }
    }
    return validateProject(project)
  }
  await prepareFolderScripts(data)
  await prepareFolderLegacyJs(data)
  return folderFilesToProject(data, { bakePart })
}
