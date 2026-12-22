import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { rigJointsJson, type PackageManifest } from '../core/parts/partPackage'
import { posableArraysJson } from '../core/rig/rigPose'
import { SCENE_VERSION, type SceneJSON } from '../core/types'
import { buildPackage } from './buildPackage'
import { createOipIdleInstance } from './oipIdleRuntime'
import { legacyJsCompat } from './legacyJsCompatImpl'
import { webCompatibilityReason } from './physicsSignature'
import { shippedBehavior } from './shippedParts.node'
import { validateOipPart } from './validateOipPart'
import { validatePart } from './validatePart'

const ROOT = resolve(process.cwd(), 'src')
const QUARANTINED = new Set([
  'sim/embeddedBehavior.ts',
  'sim/legacyJsCompatImpl.ts',
  'sim/world.ts',
  'sim/worker.ts',
  'sim/nativePlan.worker.ts',
  'sim/frameWire.ts',
  'sim/cargoWire.ts',
])

const STATIC_IMPORT_RE = /(?:^|\n)\s*(?:import|export)\s+(?!type\b)(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g

function resolveRelative(fromFile: string, spec: string): string | null {
  if (!spec.startsWith('.')) return null
  const clean = spec.split('?')[0]!
  const base = resolve(dirname(fromFile), clean)
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), join(base, 'index.tsx')]) {
    if (existsSync(candidate) && candidate.startsWith(ROOT)) return candidate
  }
  return null
}

function collectStaticReachable(entries: string[]): Map<string, string[]> {
  const visited = new Map<string, string[]>()
  const queue: [string, string[]][] = entries.map((e) => [resolve(ROOT, e), [e]])
  while (queue.length > 0) {
    const [file, chain] = queue.shift()!
    const rel = file.slice(ROOT.length + 1).replace(/\\/g, '/')
    if (visited.has(rel)) continue
    visited.set(rel, chain)
    if (!rel.endsWith('.ts') && !rel.endsWith('.tsx')) continue
    const text = readFileSync(file, 'utf8')
    for (const match of text.matchAll(STATIC_IMPORT_RE)) {
      const target = resolveRelative(file, match[1]!)
      if (!target) continue
      const targetRel = target.slice(ROOT.length + 1).replace(/\\/g, '/')
      if (!visited.has(targetRel)) queue.push([target, [...chain, targetRel]])
    }
  }
  return visited
}

function shippedCatalogParts() {
  const dirs = readdirSync('examples/parts', { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name !== '_shared')
    .map((d) => d.name)
    .sort()
  return dirs.map((name) => {
    const manifest = JSON.parse(readFileSync(`examples/parts/${name}/rig.json`, 'utf8')) as PackageManifest
    const behavior = shippedBehavior(name)
    return { name, manifest, behavior, pkg: buildPackage(manifest, behavior) }
  })
}

function oipScriptExamples() {
  const dirs = readdirSync('examples/oip-script', { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(`examples/oip-script/${d.name}/manifest.json`))
    .map((d) => d.name)
    .sort()
  return dirs.map((name) => {
    const manifest = JSON.parse(readFileSync(`examples/oip-script/${name}/manifest.json`, 'utf8')) as PackageManifest
    const behavior = readFileSync(`examples/oip-script/${name}/behavior.oips`, 'utf8')
    return { name, manifest, behavior, pkg: buildPackage(manifest, behavior) }
  })
}

describe('JS SDK quarantine boundary', () => {
  it('keeps the editor entry and OIP/adapter sim modules statically free of quarantined JS SDK modules', () => {
    const reachable = collectStaticReachable([
      'editor/main.tsx',
      'sim/client.ts',
      'sim/webWorld.ts',
      'sim/native.worker.ts',
      'sim/nativeWorldSession.ts',
      'sim/nativeWorldFrame.ts',
      'sim/validatePart.ts',
      'sim/validateOipPart.ts',
      'sim/validatePartCore.ts',
      'sim/idlePose.ts',
      'sim/oipIdleRuntime.ts',
      'sim/frameDecode.ts',
      'sim/cargoDecode.ts',
      'sim/legacyJsCompat.ts',
      'sim/physicsSignature.ts',
      'sim/projectData.ts',
    ])
    const leaks: string[] = []
    for (const target of QUARANTINED) {
      const chain = reachable.get(target)
      if (chain) leaks.push(`${target} via ${chain.join(' -> ')}`)
    }
    expect(leaks).toEqual([])
  })

  it('matches embeddedBehavior idle poses across all shipped catalog parts', () => {
    const parts = shippedCatalogParts()
    expect(parts.length).toBeGreaterThanOrEqual(39)
    for (const { name, pkg } of parts) {
      const jointsJson = rigJointsJson(pkg.geometry)
      const arraysJson = posableArraysJson(pkg.geometry)
      const paramsList = name === 'vision-camera' ? ['{}', JSON.stringify({ tiltDeg: 30 })]
        : name === 'turntable-conveyor' ? ['{}', JSON.stringify({ deckAngleDeg: 45 })]
          : ['{}']
      for (const paramsJson of paramsList) {
        const oip = createOipIdleInstance(pkg.behavior, paramsJson, jointsJson, arraysJson)
        const legacy = legacyJsCompat.createIdleInstance(pkg.behavior, paramsJson, jointsJson, arraysJson)
        expect(!!oip, `${name}: oip instance`).toBe(!!legacy)
        if (!oip || !legacy) continue
        try {
          expect(oip.componentProgram, `${name}: componentProgram`).toBe(legacy.componentProgram)
          for (let i = 0; i < 12; i++) {
            const input = pkg.interactive && i === 2 ? { used: true } : {}
            const a = oip.step(input, 1 / 60)
            const b = legacy.step(input, 1 / 60)
            expect(a, `${name} (${paramsJson}) tick ${i}`).toEqual(b)
          }
        } finally {
          oip.dispose()
          legacy.dispose()
        }
      }
    }
  })

  it('validates all shipped catalog parts and OIP Script examples through validateOipPart', () => {
    for (const { name, manifest, behavior } of [...shippedCatalogParts(), ...oipScriptExamples()]) {
      const direct = validateOipPart(manifest, behavior)
      const dispatched = validatePart(manifest, behavior)
      expect(direct.ok, `${name}: ${direct.diagnostics.map((d) => d.message).join('; ')}`).toBe(true)
      expect(dispatched).toEqual(direct)
    }
  })

  it('routes OIP scenes to Rust and keeps external controller modules separate from behavior.js', () => {
    const allOip = [...shippedCatalogParts(), ...oipScriptExamples()].map((entry) => entry.pkg)
    const oipScene: SceneJSON = {
      version: SCENE_VERSION,
      packages: allOip,
      parts: allOip.map((pkg, i) => ({
        type: 'part' as const,
        id: `p${i}`,
        packageId: pkg.id,
        position: [i * 3, 0, 0] as [number, number, number],
        rotationY: 0,
        params: {},
      })),
    }
    const query = new URLSearchParams()
    expect(webCompatibilityReason(query, oipScene, false)).toBeUndefined()
    expect(webCompatibilityReason(query, oipScene, true)).toBe('controller')

    const jsPkg = { ...allOip[0]!, id: 'legacy.part', behavior: 'definePart({ step() {} })' }
    const jsScene: SceneJSON = {
      version: SCENE_VERSION,
      packages: [jsPkg],
      parts: [{ type: 'part', id: 'legacy', packageId: jsPkg.id, position: [0, 0, 0], rotationY: 0, params: {} }],
    }
    expect(webCompatibilityReason(query, jsScene, false)).toBe('javascript')
    expect(webCompatibilityReason(query, jsScene, true)).toBe('controller')

    // A page that shares memory can end a module's scan, so only its parts decide.
    vi.stubGlobal('crossOriginIsolated', true)
    expect(webCompatibilityReason(query, oipScene, true)).toBeUndefined()
    expect(webCompatibilityReason(query, jsScene, true)).toBe('javascript')
    vi.unstubAllGlobals()
  })
})
