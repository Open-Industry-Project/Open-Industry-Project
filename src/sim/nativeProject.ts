import { NO_SANDBOX, partSandboxActive } from '../core/parts/partSandbox'
import { validateProject } from '../core/project/project'
import { buildPackage, type PackageManifest } from './buildPackage'

// Rust resolves folder and archive references. A folder supplies a manifest
// and source, while a snapshot already contains a versioned package.
function bake(pkg: unknown): unknown {
  if (!pkg || typeof pkg !== 'object' || 'format' in pkg || !('behavior' in pkg) || typeof pkg.behavior !== 'string') return pkg
  const { behavior, ...manifest } = pkg
  return buildPackage(manifest as PackageManifest, behavior)
}

/** Both native hosts register built-ins before resolving project-local copies. */
export function readNativeProject(raw: unknown) {
  if (!partSandboxActive()) throw new Error(NO_SANDBOX)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Expected a project document')
  const packages = 'packages' in raw ? raw.packages : []
  if (!Array.isArray(packages)) throw new Error('Expected a project library')
  const result = validateProject({ ...raw, packages: packages.map(bake) })
  if (!result.ok) throw new Error(result.errors.join('; '))
  if (result.project.module) throw new Error('External controller modules require a dedicated worker')
  return result
}
