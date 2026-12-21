import { checkDeterminism } from '../core/determinism'
import type { ParamSchema } from '../core/parts/partApi'
import { rigJointsJson, type PackageManifest } from '../core/parts/partPackage'
import { posableArraysJson } from '../core/rig/rigPose'
import { create, declarations, destroy, error, hasComponentProgram, meta, stepDirect } from './embeddedBehavior'
import type { IdleBehaviorInstance, LegacyJsCompat } from './legacyJsCompat'
import { finishPartValidation, reportsParam, type PartDiagnostic, type ValidatePartResult } from './validatePartCore'

function validateJsPart(manifest: PackageManifest, behaviorSource: string): ValidatePartResult {
  const diagnostics: PartDiagnostic[] = []
  if (!manifest?.geometry) return { ok: false, diagnostics: [{ kind: 'rig', message: 'Missing geometry in the part manifest.' }] }

  const violations = checkDeterminism(behaviorSource)
  for (const v of violations) {
    diagnostics.push({ kind: 'determinism', message: `${v.name} - ${v.reason}`, line: v.line, column: v.column })
  }

  const handle = create(behaviorSource, '{}', rigJointsJson(manifest.geometry), posableArraysJson(manifest.geometry))
  if (handle <= 0) {
    const e = error()
    if (violations.length === 0) diagnostics.push({ kind: 'load', message: e || 'part failed to load' })
    return { ok: false, diagnostics }
  }
  const params = JSON.parse(meta(handle)) as ParamSchema
  const decl = declarations(handle)
  let firstTick: Set<string> | null = null
  if (decl.hasStep) {
    const out = stepDirect(handle, { simTime: 0, position: [0, 0, 0], forward: [1, 0, 0], tags: {} }, 1 / 60)
    if (!out) diagnostics.push({ kind: 'load', message: `${decl.hasInit ? 'init() or step()' : 'step()'} threw on the first tick at default params: ${error()}` })
    else firstTick = new Set(Object.keys(out.values))
  }
  const reports = (param: string): boolean => firstTick === null || firstTick.has(param) || decl.componentReports?.includes(param) || reportsParam(behaviorSource, param)
  destroy(handle)
  error()

  return finishPartValidation(manifest, behaviorSource, undefined, params, decl, reports, 0, diagnostics)
}

function createIdleInstance(source: string, paramsJson: string, jointsJson?: string, arraysJson?: string): IdleBehaviorInstance | null {
  const handle = create(source, paramsJson, jointsJson, arraysJson)
  if (handle === 0) return null
  const componentProgram = hasComponentProgram(handle)
  return {
    componentProgram,
    step(input, dt) {
      const out = stepDirect(handle, input, dt)
      if (!out) return null
      return { joints: out.joints, subPoses: out.subPoses, lamps: out.lamps, idle: out.idle }
    },
    dispose() {
      destroy(handle)
    },
  }
}

export const legacyJsCompat: LegacyJsCompat = { validateJsPart, createIdleInstance }
