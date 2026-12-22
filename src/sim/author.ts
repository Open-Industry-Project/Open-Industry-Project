import { AuthorError, type ProjectDiagnostic, type ProjectServices } from '../core/api/author'
import { dialectRefusal, isKnownDialect } from '../core/dialect'
import { rigJointsJson, type PartPackage } from '../core/parts/partPackage'
import { NO_SANDBOX, partSandboxActive } from '../core/parts/partSandbox'
import { compilePartScript } from '../core/parts/partScript'
import { posableArraysJson } from '../core/rig/rigPose'
import type { SdkPartParams } from '../core/types'
import type { LocalPlcLink } from '../plc/link/plcLink'
import { canRunModules } from '../plc/moduleHost'
import { moduleOf } from '../plc/moduleManifest'
import { DEFAULT_SCAN_MS } from '../plc/scanSettings'
import { assignIo, importIoList, ioTargetFor } from '../plc/sceneIo'
import { StError } from '../plc/types'
import { formatPartDiagnostics, validatePart } from './validatePart'
import { create, destroy, error } from './embeddedBehavior'
import { projectControllers } from './projectRuntime'

/** A valid definition can still fail to bind a placement, for example
 * when a timer's duration is zero or two channels require different types. */
function bindingIssue(pkg: PartPackage, params: string): string {
  const geo = pkg.geometry
  const handle = create(pkg.behavior, params, rigJointsJson(geo), posableArraysJson(geo), geo.kind === 'rig' ? geo : undefined)
  if (!handle) return error()
  destroy(handle)
  error() // discard teardown errors, as validatePart does
  return ''
}

/** Use the same idle controller cache as execution. A draft can be checked
 * and then run without a second compile or any writes to a running PLC. */
export function authorServices(kept = new Map<string, LocalPlcLink>()): ProjectServices {
  const checked = new WeakMap<SdkPartParams, { pkg: PartPackage; issue: string }>()
  return {
    define(manifest, behavior) {
      if (!partSandboxActive()) throw Error(NO_SANDBOX)
      const result = validatePart(manifest, behavior)
      if (result.ok && result.package) return result.package
      throw new AuthorError('invalid_edit', formatPartDiagnostics(result.diagnostics), undefined,
        result.diagnostics.map(d => ({ ...d, kind: 'package', packageId: manifest.id })))
    },
    assignIo({ scene, stProgram = '' }, { csv, poll }) {
      const target = poll && ioTargetFor({ mode: 'poll', inputBase: poll[0], outputBase: poll[1] })
      return csv === undefined ? assignIo(scene, stProgram, target) : importIoList(scene, stProgram, csv, target)
    },
    validate(project) {
      if (!partSandboxActive()) return [{ kind: 'sandbox', message: NO_SANDBOX }]
      const errors: ProjectDiagnostic[] = []
      const packages = new Map<string, PartPackage>()
      for (const pkg of project.packages ?? []) {
        const { error, code, line, column } = compilePartScript(pkg.behavior)
        if (error) errors.push({
          kind: 'package', packageId: pkg.id, code, line, column,
          message: pkg.id + (line ? ':' + line + ':' + column : '') + ': ' + error,
        })
        else packages.set(pkg.id, pkg)
      }
      // Retain only weak references between edits. Equal configurations
      // within one bulk placement can share the same binding check.
      const seen = new Map<PartPackage, Map<string, string>>()
      for (const part of project.scene.parts) {
        if (part.type !== 'part') continue
        const pkg = packages.get(part.packageId)
        if (!pkg) continue
        const cached = checked.get(part.params)
        let issue = cached?.pkg === pkg ? cached.issue : undefined
        if (issue === undefined) {
          const params = JSON.stringify(part.params)
          const byParams = seen.get(pkg) ?? new Map<string, string>()
          issue = byParams.get(params) ?? bindingIssue(pkg, params)
          byParams.set(params, issue)
          seen.set(pkg, byParams)
          checked.set(part.params, { pkg, issue })
        }
        if (issue) errors.push({ kind: 'binding', partId: part.id, packageId: pkg.id, message: part.id + ': ' + issue })
      }
      if (!isKnownDialect(project.stDialect)) errors.push({ kind: 'program', message: dialectRefusal(project.stDialect) })
      else if (project.module && !canRunModules()) errors.push({ kind: 'program', message: 'External controller modules require a dedicated worker' })
      else try {
        if (project.module) moduleOf(project.module)
        else projectControllers(project.scene, project.stProgram ?? '', project.controller, project.stScanMs ?? DEFAULT_SCAN_MS, { kept })
      } catch (error) {
        const location = error instanceof StError ? ':' + error.pos.line + ':' + error.pos.col : ''
        errors.push({
          kind: 'program', message: 'program' + location + ': ' + (error instanceof Error ? error.message : String(error)),
          ...(error instanceof StError && { line: error.pos.line, column: error.pos.col }),
        })
      }
      return errors
    },
  }
}
