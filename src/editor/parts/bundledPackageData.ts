// The data-driven load path for first-party parts. This reads the committed part-package files
// (rig.json and behavior.oips) as data, the same shape a user/desktop/scene-embedded part
// loads through. rig.json is the thin manifest (head + geometry + materials + url-referenced assets);
//
// Vite's import.meta.glob bundles these at build time (eager), so there's no runtime fs and no per-part import
// to maintain: adding a part is just dropping its folder.

import { buildPackage } from '../../sim/buildPackage'
import type { PackageManifest } from '../../sim/buildPackage'
import type { PartPackage } from '../../core/parts/partPackage'
import { prepareScriptCompiler, uncachedOipScript } from '../../core/parts/oipBackend'
import { catalogSources } from '../../core/parts/oipBuiltins.generated'
import { readBehaviorSource } from '../../core/parts/oipSource'

// Eager glob: the JSON manifest as a parsed object, the behavior as raw text. Keys are module paths like
// '../../../examples/parts/diverter/rig.json'. Only folders with a rig.json are first-party packages.
const RIGS = import.meta.glob('../../../examples/parts/*/rig.json', { eager: true, import: 'default' }) as Record<string, PackageManifest>
// Dev reads live files for HMR. A production build verifies the cache first and
// reuses its keys so each behavior ships once in the first frame.
const liveSources = import.meta.env.DEV
  ? import.meta.glob<string>('../../../examples/parts/*/behavior.oips', { eager: true, query: '?raw', import: 'default' })
  : undefined

// CRLF → LF: git may check the behavior out with CRLF on Windows. LF is the canonical form, so normalize for
// deterministic, OS-independent packages.
const lf = (s?: string): string | undefined => s?.replace(/\r\n/g, '\n')

// The native script host installs its compiler synchronously. Only the editor
// needs to wait for uncached sources at startup or after a hot reload.
export function prepareBundledScripts(): Promise<void> | undefined {
  if (liveSources && Object.values(liveSources).some(source => uncachedOipScript(lf(source)!))) return prepareScriptCompiler()
}

export interface BundledPartData {
  dir: string
  manifest: PackageManifest
  behavior: string
}

/** The committed first-party part folders, paired (manifest + behavior), sorted by dir for a stable order. */
export function bundledPartData(): BundledPartData[] {
  const out: BundledPartData[] = []
  for (const [path, manifest] of Object.entries(RIGS)) {
    const dir = path.split('/').at(-2)!
    const base = path.slice(0, -'rig.json'.length)
    const behavior = readBehaviorSource(undefined, liveSources ? lf(liveSources[base + 'behavior.oips']) : catalogSources[dir])
    if ('error' in behavior) throw Error(dir + ': ' + behavior.error)
    out.push({ dir, manifest, behavior: behavior.source })
  }
  return out.sort((a, b) => a.dir.localeCompare(b.dir))
}

/** Build every committed first-party part into a validated PartPackage (throws on an invalid one).
 *  `loadBundledExamples` registers these directly. */
export function bundledPackagesFromData(): PartPackage[] {
  return bundledPartData().map((d) => buildPackage(d.manifest, d.behavior))
}

/** The committed first-party part with this package id (manifest + behavior), or undefined. */
export function bundledPartById(id: string): BundledPartData | undefined {
  return bundledPartData().find((d) => d.manifest.id === id)
}
