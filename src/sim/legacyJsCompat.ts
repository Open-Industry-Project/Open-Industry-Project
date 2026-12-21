import type { PackageManifest } from '../core/parts/partPackage'
import type { SubPose } from '../core/rig/rigPose'
import type { ValidatePartResult } from './validatePartCore'

export interface IdleStepOutput {
  joints: Record<string, number>
  subPoses: Record<string, SubPose>
  lamps: Record<string, boolean>
  idle?: boolean
}

export interface IdleBehaviorInstance {
  readonly componentProgram: boolean
  step(input: { used?: boolean; usedLinks?: string[]; zones?: Record<string, number> }, dt: number): IdleStepOutput | null
  dispose(): void
}

/** Lazy quarantine boundary for legacy JavaScript (behavior.js) part validation and idle previews. */
export interface LegacyJsCompat {
  validateJsPart(manifest: PackageManifest, behaviorSource: string): ValidatePartResult
  createIdleInstance(source: string, paramsJson: string, jointsJson?: string, arraysJson?: string): IdleBehaviorInstance | null
}

let loaded: LegacyJsCompat | null = null
let pending: Promise<LegacyJsCompat> | null = null

export function legacyJsCompatReady(): boolean {
  return loaded !== null
}

export function getLegacyJsCompat(): LegacyJsCompat | null {
  return loaded
}

export function prepareLegacyJsCompat(): Promise<LegacyJsCompat> {
  if (loaded) return Promise.resolve(loaded)
  return (pending ??= import('./legacyJsCompatImpl').then((mod) => {
    loaded = mod.legacyJsCompat
    return loaded
  }, (error) => {
    pending = null
    throw error
  }))
}

// Headless tools and tests call synchronous validators directly. In the browser
// editor, legacy behavior.js support loads only when a JS part is encountered.
if ((import.meta as ImportMeta & { env?: { SSR?: boolean } }).env?.SSR) {
  await prepareLegacyJsCompat()
}
