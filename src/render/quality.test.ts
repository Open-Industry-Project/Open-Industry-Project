import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AMBIENT_OCCLUSION_KEY,
  ambientOcclusion,
  ambientOcclusionPref,
  applyQualityOverrides,
  createAdaptiveQuality,
  reflectFloor,
  floorReflectionsPref,
  graphicsTierPref,
  GRAPHICS_TIER_KEY,
  setAmbientOcclusionPref,
  setFloorReflectionsPref,
  setGraphicsTierPref,
  setRendererPref,
  type RenderQuality,
} from './quality'
import { wantsWebGPU } from './viewport/preference'

const MOBILE: RenderQuality = {
  tier: 'mobile',
  pixelRatioCap: 1.5,
  msaaSamples: 0,
  singlePass: true,
  maxShadowMapSize: 1024,
}

const q = (search: string) => applyQualityOverrides(MOBILE, new URLSearchParams(search))

describe('applyQualityOverrides', () => {
  it('leaves the tier alone when nothing is asked for', () => {
    expect(q('?scene=demo')).toEqual(MOBILE)
  })

  it('?dpr and ?msaa move one field each, which is the whole point of having them', () => {
    expect(q('?dpr=2')).toEqual({ ...MOBILE, pixelRatioCap: 2 })
    expect(q('?msaa=4')).toEqual({ ...MOBILE, msaaSamples: 4 })
    // both together is a legitimate (if less informative) third arm
    expect(q('?dpr=2&msaa=4')).toEqual({ ...MOBILE, pixelRatioCap: 2, msaaSamples: 4 })
  })

  it('ignores out-of-range values rather than clamping them', () => {
    // a clamped typo would silently become a third arm; an ignored one shows up as the unchanged
    // value in the benchmark's config block, where it can be seen (editor/bench.ts)
    expect(q('?dpr=99')).toEqual(MOBILE)
    expect(q('?dpr=0')).toEqual(MOBILE)
    expect(q('?dpr=abc')).toEqual(MOBILE)
    expect(q('?msaa=3')).toEqual(MOBILE) // not a count any backend honours
    expect(q('?msaa=16')).toEqual(MOBILE)
  })

  it('?overlaypass / ?nooverlaypass move the pass count', () => {
    expect(q('?overlaypass').singlePass).toBe(false)
    expect(q('?overlaypass=1').singlePass).toBe(false)
    expect(q('?nooverlaypass').singlePass).toBe(true)
  })
})

/** a real-enough localStorage for the tier preference's read/write pair */
function fakeStorage(seed: Record<string, string> = {}) {
  const map = new Map(Object.entries(seed))
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
    raw: map,
  }
}

describe('viewport quality', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  const desktop: RenderQuality = { ...MOBILE, tier: 'desktop', msaaSamples: 4, singlePass: false }

  it('requires desktop, multiple passes and MSAA even when ?ao is requested', () => {
    vi.stubGlobal('location', { search: '?ao' })
    expect(ambientOcclusion(desktop)).toBe(true)
    expect(ambientOcclusion({ ...desktop, tier: 'mobile' })).toBe(false)
    expect(ambientOcclusion({ ...desktop, singlePass: true })).toBe(false)
    expect(ambientOcclusion({ ...desktop, msaaSamples: 0 })).toBe(false)
  })

  it('allows one-load ambient occlusion overrides without changing either stored effect', () => {
    const store = fakeStorage()
    vi.stubGlobal('localStorage', store)
    expect(ambientOcclusion(desktop)).toBe(false)
    setAmbientOcclusionPref(true)
    expect(store.raw.get(AMBIENT_OCCLUSION_KEY)).toBe('on')
    expect(ambientOcclusion(desktop)).toBe(true)
    vi.stubGlobal('location', { search: '?noao' })
    expect(ambientOcclusion(desktop)).toBe(false)
    expect(ambientOcclusionPref()).toBe(true)
    vi.stubGlobal('location', { search: '' })
    setAmbientOcclusionPref(false)
    expect(ambientOcclusion(desktop)).toBe(false)
    expect(reflectFloor(desktop)).toBe(true)
    vi.stubGlobal('location', { search: '?ao' })
    expect(ambientOcclusion(desktop)).toBe(true)
    expect(ambientOcclusionPref()).toBe(false)
    expect(store.raw.has(AMBIENT_OCCLUSION_KEY)).toBe(false)
  })

  it('allows reflections only on a multi-pass view and keeps URL overrides out of storage', () => {
    vi.stubGlobal('localStorage', fakeStorage())
    const multi = q('?overlaypass')
    expect(reflectFloor(multi)).toBe(true)
    expect(reflectFloor(MOBILE)).toBe(false)
    vi.stubGlobal('location', { search: '?nofloorreflect' })
    expect(reflectFloor(multi)).toBe(false)
    expect(floorReflectionsPref()).toBe(true)
    vi.stubGlobal('location', { search: '' })
    setFloorReflectionsPref(false)
    expect(reflectFloor(multi)).toBe(false)
  })

  it('adapts only on request, limits size changes and recovers slowly', () => {
    const ratios: number[] = []
    const sample = (n: number) => ratios.push(n)
    const off = createAdaptiveQuality(MOBILE, sample)
    for (let i = 0; i < 60; i++) off.tick(0.05)
    expect(ratios).toEqual([])
    vi.stubGlobal('location', { search: '?drs' })
    const on = createAdaptiveQuality(MOBILE, sample)
    for (let i = 0; i < 31; i++) on.tick(0.05)
    expect(ratios).toEqual([1.4])
    for (let i = 0; i < 300; i++) on.tick(0.05)
    expect(ratios.at(-1)).toBe(0.75)
    for (let i = 0; i < 60; i++) on.tick(0.008)
    expect(ratios.at(-1)).toBe(0.8)
    for (let i = 0; i < 1800; i++) on.tick(0.008)
    expect(ratios.at(-1)).toBe(MOBILE.pixelRatioCap)
  })

  it('asks for WebGPU unless WebGL is stored, while URL flags win for one load', () => {
    vi.stubGlobal('localStorage', fakeStorage())
    vi.stubGlobal('location', { search: '' })
    expect(wantsWebGPU()).toBe(true)
    setRendererPref('webgl')
    expect(wantsWebGPU()).toBe(false)
    setRendererPref('auto')
    expect(wantsWebGPU()).toBe(true)
    vi.stubGlobal('location', { search: '?webgpu' })
    setRendererPref('webgl')
    expect(wantsWebGPU()).toBe(true)
    vi.stubGlobal('location', { search: '?nowebgpu' })
    expect(wantsWebGPU()).toBe(false)
  })
})

describe('graphicsTierPref', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('ignores a junk stored value instead of forcing a bad tier', () => {
    vi.stubGlobal('localStorage', fakeStorage({ [GRAPHICS_TIER_KEY]: 'potato' }))
    expect(graphicsTierPref()).toBe('auto')
  })

  it('survives a non-DOM host and storage that throws', () => {
    vi.stubGlobal('localStorage', undefined)
    expect(graphicsTierPref()).toBe('auto')
    expect(() => setGraphicsTierPref('mobile')).not.toThrow()
    vi.stubGlobal('localStorage', {
      getItem: () => {
        throw new Error('denied')
      },
      setItem: () => {
        throw new Error('denied')
      },
      removeItem: () => {
        throw new Error('denied')
      },
    })
    expect(graphicsTierPref()).toBe('auto')
    expect(() => setGraphicsTierPref('desktop')).not.toThrow()
  })
})

describe('floorReflectionsPref', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('stays on without storage', () => {
    vi.stubGlobal('localStorage', undefined)
    expect(floorReflectionsPref()).toBe(true)
    expect(() => setFloorReflectionsPref(false)).not.toThrow()
  })
})
