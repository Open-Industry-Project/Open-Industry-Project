import { beforeEach, describe, expect, it } from 'vitest'
import type { PartPackage } from './partPackage'
import { PACKAGE_FORMAT } from './partPackage'
import { behaviorOnlyChange } from './partReload'
import {
  clearPackages,
  getPackage,
  onPackagesChanged,
  packageRev,
  registerPackage,
  registerScenePackages,
  registryRevision,
  unregisterPackage,
  withProjectPackages,
} from './partRegistry'

// The registry's change-detection contract, which the hot-reload seam relies on.
// A content-identical re-register is a silent no-op (no listener fan-out, no rev bump). The dev-HMR sweep rebuilds
// every bundled part on any one-file save, so only the part that actually changed reaches the render/sim reload seam.
// A real change notifies and bumps the rev that partSignature folds in.

const pkg = (id: string, behavior: string, extra?: Partial<PartPackage>): PartPackage =>
  ({ format: PACKAGE_FORMAT, id, name: id, params: {}, geometry: { kind: 'rig', links: [{ name: 'deck', shape: { kind: 'box', size: [1, 0.1, 1] }, offset: [0, -0.05, 0], conveys: true }], joints: [], bounds: { length: 1, width: 1, top: 0.05, bottom: -0.1 } }, behavior, ...extra }) as unknown as PartPackage

describe('partRegistry change detection (rev + no-op re-register)', () => {
  beforeEach(clearPackages)

  it('restores nested library scopes and keeps host subscriptions and memo revisions isolated', () => {
    const local = pkg('p.device', 'host')
    registerPackage(local, true)
    const before = registryRevision()
    const a = { packages: Object.freeze([pkg(local.id, 'a')]) }
    const b = { packages: Object.freeze([pkg(local.id, 'b')]) }
    const events: string[] = []
    const off = onPackagesChanged(id => events.push(id))
    try {
      const rev = withProjectPackages(a, () => {
        const revision = registryRevision()
        expect(getPackage(local.id)).toBe(a.packages[0])
        expect(() => withProjectPackages(b, () => {
          expect(registryRevision()).not.toBe(revision)
          expect(getPackage(local.id)).toBe(b.packages[0])
          throw Error('cancel')
        })).toThrow('cancel')
        expect(registryRevision()).toBe(revision)
        return revision
      })
      expect(withProjectPackages(a, registryRevision)).toBe(rev)
      withProjectPackages(a, () => unregisterPackage(local.id))
      expect(withProjectPackages(a, () => getPackage(local.id))).toBe(a.packages[0])
      expect(getPackage(local.id)).toBe(local)
      expect(registryRevision()).toBe(before)
      expect(events).toEqual([])
    } finally { off() }
  })

  it('a content-identical re-register is silent: no notify, no rev bump, original object kept', () => {
    const events: string[] = []
    const off = onPackagesChanged((id) => events.push(id))
    const original = pkg('p.a', 'definePart({})')
    expect(registerPackage(original, true)).toBe(true)
    const rev = packageRev('p.a')
    expect(rev).toBeGreaterThan(0)

    // a fresh object with identical content - exactly what the HMR sweep rebuilds for unchanged parts
    expect(registerPackage(pkg('p.a', 'definePart({})'), true)).toBe(false)
    expect(events).toEqual(['p.a'])
    expect(packageRev('p.a')).toBe(rev)
    expect(getPackage('p.a')).toBe(original) // the registered object survives a no-op replace
    off()
  })

  it('a content change notifies and bumps the rev', () => {
    const events: string[] = []
    const off = onPackagesChanged((id) => events.push(id))
    registerPackage(pkg('p.a', 'definePart({})'))
    const rev = packageRev('p.a')
    expect(registerPackage(pkg('p.a', 'definePart({ step() {} })'))).toBe(true)
    expect(events).toEqual(['p.a', 'p.a'])
    expect(packageRev('p.a')).toBeGreaterThan(rev)
    off()
  })

  it('only reuses geometry when both scripts use the same static rig and parameter schema', () => {
    const before = pkg('p.a', 'definePart({ step() {} })')
    const after = pkg('p.a', 'definePart({ react() {} })')
    expect(behaviorOnlyChange(before, after)).toBe(true)
    const procedural = pkg('p.a', 'const size = 1; definePart({ geometry(g) { return g.box(size) } })')
    expect(behaviorOnlyChange(procedural, after)).toBe(false)
    expect(behaviorOnlyChange(before, procedural)).toBe(false)
    expect(behaviorOnlyChange(procedural, { ...procedural, behavior: procedural.behavior.replace('1', '2') })).toBe(false)
    expect(behaviorOnlyChange(before, { ...after, params: { size: { type: 'number', default: 2 } } })).toBe(false)
    expect(behaviorOnlyChange(before, { ...after, behavior: 'definePart({ robot: true })' })).toBe(false)
    expect(behaviorOnlyChange(before, { ...after, behavior: 'definePart({' })).toBe(false)
  })

  it('re-registering after unregister gets a fresh, never-repeated rev', () => {
    const p = pkg('p.a', 'definePart({})')
    registerPackage(p)
    const rev = packageRev('p.a')
    unregisterPackage('p.a')
    expect(packageRev('p.a')).toBe(0)
    registerPackage(p)
    expect(packageRev('p.a')).toBeGreaterThan(rev) // the counter is global - a rev can't repeat
  })

  it('unregister clears authoritative status: a scene snapshot of the id can register again', () => {
    registerPackage(pkg('p.user', 'v2'), true) // the user's own library copy
    unregisterPackage('p.user') // deleted from the library
    registerScenePackages([pkg('p.user', 'v1')]) // a scene that embeds the old snapshot
    expect(getPackage('p.user')?.behavior).toBe('v1') // not skipped: the scene stays self-contained
  })

  it('registerScenePackages still skips authoritative ids and diff-registers the rest', () => {
    const events: string[] = []
    registerPackage(pkg('p.mine', 'v2'), true) // the locally-edited authoritative copy
    registerPackage(pkg('p.foreign', 'v1'))
    const off = onPackagesChanged((id) => events.push(id))
    registerScenePackages([
      pkg('p.mine', 'v1'), // stale scene snapshot of an authoritative id → ignored
      pkg('p.foreign', 'v1'), // identical content → silent no-op
      pkg('p.new', 'v1'), // genuinely new → registers
    ])
    expect(events).toEqual(['p.new'])
    expect(getPackage('p.mine')?.behavior).toBe('v2')
    off()
  })
})
