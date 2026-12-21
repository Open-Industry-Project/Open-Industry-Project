// One structured entry that validates a custom part end-to-end and returns located, typed diagnostics
// instead of throwing on the first failure. OIP Script parts validate purely through Rust without loading
// the legacy JavaScript behavior runtime; legacy behavior.js parts route through legacyJsCompat.

import { isOipScript } from '../core/parts/oipSource'
import type { PackageManifest } from '../core/parts/partPackage'
import { getLegacyJsCompat } from './legacyJsCompat'
import { validateOipPart } from './validateOipPart'
import type { ValidatePartResult } from './validatePartCore'

export { formatPartDiagnostics, type PartDiagnostic, type PartDiagnosticKind, type ValidatePartResult } from './validatePartCore'

/**
 * Validate a custom part (manifest + behavior source) and collect all problems as typed diagnostics.
 * Never throws on invalid input. On success, `package` holds the built PartPackage.
 */
export function validatePart(manifest: PackageManifest, behaviorSource: string): ValidatePartResult {
  if (!manifest?.geometry) return { ok: false, diagnostics: [{ kind: 'rig', message: 'Missing geometry in the part manifest.' }] }
  if (isOipScript(behaviorSource)) return validateOipPart(manifest, behaviorSource)
  const compat = getLegacyJsCompat()
  if (!compat) {
    return {
      ok: false,
      diagnostics: [{ kind: 'load', message: 'Legacy JavaScript part support is not loaded yet. Await prepareLegacyJsCompat() first.' }],
    }
  }
  return compat.validateJsPart(manifest, behaviorSource)
}
