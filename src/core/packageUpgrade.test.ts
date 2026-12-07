import { describe, expect, it } from 'vitest'
import { canonicalMeshParts } from './geometry/geometryEval'
import { PACKAGE_FORMAT, type PackageUpgrade } from './parts/partPackage'
import { validatePartPackage } from './parts/partValidate'
import { canonicalSnap, OLDEST_PACKAGE_FORMAT, PACKAGE_UPGRADES, upgradeStoredPackage } from './parts/partUpgrade'

// A valid stored package at the current format: the smallest thing validatePartPackage accepts.
const stored = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  format: PACKAGE_FORMAT,
  id: 't.deck',
  name: 'Deck',
  params: {},
  behavior: 'definePart({ step() {} })',
  geometry: { kind: 'rig', links: [{ name: 'deck', shape: { kind: 'box', size: [1, 0.1, 0.5] }, offset: [0, -0.05, 0], conveys: true }], joints: [], bounds: { length: 1, width: 0.5, top: 0.05, bottom: -0.1 } },
  ...over,
})

describe('upgradeStoredPackage', () => {
  it('returns a current package itself, uncopied, with nothing to report', () => {
    const raw = stored()
    const { pkg, repairs } = upgradeStoredPackage(raw)
    expect(pkg).toBe(raw)
    expect(repairs).toEqual([])
    expect(validatePartPackage(pkg)).toEqual([])
  })

  it('runs each step in order from the stored format, stamps the new one, and reports what changed', () => {
    // a pretend history: format 1 called it `len`, 2 renamed it `length`, 3 moved it under `size`
    const upgrades: Record<number, PackageUpgrade> = {
      1: (p) => {
        const { len, ...rest } = p as { len?: number }
        return { pkg: { ...rest, length: len }, notes: ['len -> length'] }
      },
      2: (p) => {
        const { length, ...rest } = p as { length?: number }
        return { pkg: { ...rest, size: { length } }, notes: [] }
      },
    }
    const raw = { format: 1, id: 't.old', len: 2 }
    const before = structuredClone(raw)
    const { pkg, repairs } = upgradeStoredPackage(raw, upgrades, 3)
    expect(pkg).toEqual({ format: 3, id: 't.old', size: { length: 2 } })
    expect(repairs).toEqual(['package format 1 -> 3: len -> length'])
    expect(raw).toEqual(before) // a room's copy is shared: never mutated
  })

  it('leaves a package it cannot carry forward unchanged, for the validator to name', () => {
    // a step is missing: nothing half-upgraded comes out
    const gap = { format: 1, id: 't.gap' }
    expect(upgradeStoredPackage(gap, { 2: (p) => ({ pkg: p, notes: [] }) }, 3)).toEqual({ pkg: gap, repairs: [] })
    // saved by a newer build: refused by name, not as a corrupt file
    const newer = stored({ format: PACKAGE_FORMAT + 1 })
    expect(upgradeStoredPackage(newer).pkg).toBe(newer)
    expect(validatePartPackage(newer)).toEqual([{ field: 'format', message: expect.stringContaining('saved by a newer version') }])
    for (const junk of [null, undefined, 'x', 3, {}, { format: 'one' }]) expect(upgradeStoredPackage(junk).pkg).toBe(junk)
  })

  // `exposes` (a scoped cell's public tags) retired with PLC tag scoping. A stored package keeps loading,
  // without it: the field described nothing that runs, and a package problem would delete the part on load.
  it('drops a retired exposes from a stored package, and reports it', () => {
    const raw = stored({ exposes: [{ tag: 'done', dir: 'out', type: 'BOOL' }] })
    const { pkg, repairs } = upgradeStoredPackage(raw)
    expect('exposes' in pkg).toBe(false)
    expect(repairs).toEqual(["retired exposes (a scoped cell's public tags) dropped"])
    expect(validatePartPackage(pkg)).toEqual([])
    expect('exposes' in raw).toBe(true) // a room's copy is shared: never mutated
  })

  // `snap.ports` / `snap.rails` retired with no declarer. A custom part saved with them
  // keeps loading, keeps its other snap kinds, and stops snapping by those two.
  it('drops retired snap ports and rails from a stored package, keeps the rest of its snap block, and reports it', () => {
    const mounts = [{ at: [0, 0, 0], accepts: 'face' }]
    const raw = stored({
      snap: { mounts, ports: [{ at: [0, 0, 0], dir: [1, 0], kind: 'x' }], rails: [{ kind: 'din', from: [0, 0, 0], to: [1, 0, 0], dir: [0, 1] }] },
    })
    const { pkg, repairs } = upgradeStoredPackage(raw)
    expect((pkg as { snap: unknown }).snap).toEqual({ mounts })
    expect(repairs).toEqual(['retired snap.ports and snap.rails dropped'])
    expect(validatePartPackage(pkg)).toEqual([])
    expect('ports' in (raw.snap as object)).toBe(true) // never mutated
  })

  // RETIRED_SHAPE_KINDS is empty, so a stored chain lane is not dropped. It reaches validation, which refuses it
  // as an unknown kind.
  it('keeps a chain link (RETIRED_SHAPE_KINDS is empty), so validation refuses it', () => {
    const raw = stored({
      geometry: {
        kind: 'rig',
        links: [
          { name: 'base', shape: { kind: 'box', size: [1, 0.1, 1] }, offset: [0, 0, 0] },
          { name: 'lane', parent: 'base', shape: { kind: 'chain' }, offset: [0, 0, 0] },
        ],
        joints: [],
      },
    })
    const { pkg, repairs } = upgradeStoredPackage(raw)
    expect((pkg.geometry as { links: { name: string }[] }).links.map((l) => l.name)).toEqual(['base', 'lane'])
    expect(repairs.some((r) => r.includes('retired rig link'))).toBe(false)
    expect(validatePartPackage(pkg).map((p) => p.field)).toContain('geometry.links[1].shape.kind')
  })
})

describe('a format older than the oldest this build carries forward', () => {
  it('is left as it is, and the validator refuses it', () => {
    const old = stored({ format: OLDEST_PACKAGE_FORMAT - 1 })
    expect(upgradeStoredPackage(old)).toEqual({ pkg: old, repairs: [] })
    expect(validatePartPackage(old)).toEqual([{ field: 'format', message: expect.stringContaining('unsupported or missing package format') }])
  })
})

describe('words older formats used', () => {
  const rig = (links: Record<string, unknown>[]) => ({ kind: 'rig', joints: [], links, bounds: { length: 1, width: 1, top: 1 } })
  const at = [0, 0, 0]

  it('the retired sweep geometry is refused, by name and with what to do instead', () => {
    const sweep = stored({
      id: 't.swept',
      params: { length: { type: 'number', default: 3 } },
      geometry: {
        kind: 'mesh',
        sweep: { profile: [[-0.1, -0.5], [-0.1, 0.5], [0, 0.5], [0, -0.5]], length: 3, lengthParam: 'length', arcRadius: 2 },
        bounds: { length: 3, width: 1, height: 0.1 },
        conveys: true,
      },
    })
    expect(validatePartPackage(sweep)).toEqual([{ field: 'geometry.kind', message: expect.stringContaining('was retired: draw the bed in the behavior') }])
  })

  it('the format 2 stair words are refused, by name', () => {
    const box = { kind: 'box', size: [0.05, 0.05, 0.05] }
    const problems = validatePartPackage(stored({ snap: { stairMount: { accepts: 'deck', widthParam: 'width', stepsParam: 'numSteps', reach: 3 } }, geometry: { kind: 'rig', joints: [], links: [{ name: 'a', shape: box, offset: at, railing: 'posX', stairFoot: true }] } }))
    expect(problems.map((p) => p.field).sort()).toEqual(['geometry.links[0].railing', 'geometry.links[0].stairFoot', 'snap.stairMount'])
  })

  it('the format 3 words are refused, by name', () => {
    const fields = (geometry: Record<string, unknown>): string[] => validatePartPackage(stored({ geometry })).map((p) => p.field).sort()
    expect(fields({ kind: 'function', bounds: { length: 1, width: 1, top: 1 } })).toEqual(['geometry.kind'])
    expect(fields({ kind: 'deck', length: 1, width: 1 })).toEqual(['geometry.kind'])
    expect(fields(rig([{ name: 'a', shape: { kind: 'box', size: [1, 1, 1] }, offset: at, edges: [1, 1, 1], noCollision: true }]))).toEqual(['geometry.links[0].edges', 'geometry.links[0].noCollision'])
    const box = { kind: 'box', size: [1, 1, 1] }
    expect(fields(rig([{ name: 'r', shape: box, offset: at, array: { enabledParam: 'x' } }]))).toEqual(['geometry.links[0].array.enabledParam'])
    const cyl = { kind: 'cylinder', radius: 0.1, height: 0.1 }
    expect(fields(rig([{ name: 'l', shape: cyl, offset: at, color: [0.2, 0.2, 0.2], lamps: [{ emissive: [1, 0, 0], offColor: 'grey' }] }]))).toEqual(['geometry.links[0].color', 'geometry.links[0].lamps[0].offColor'])
    const zone = { size: [1, 2, 1], offset: [0.5, 0, 0], sizeParams: [{ axis: 0, param: 'w' }] }
    expect(fields(rig([{ name: 'f', shape: { kind: 'frame' }, offset: at, grabZone: zone, grip: { radius: -1 } }]))).toEqual(['geometry.links[0].grabZone', 'geometry.links[0].grip.radius'])
  })

  it("a stored behavior's geometry() still returning format 3 collision words is read in the current ones", () => {
    const parts = canonicalMeshParts([{ desc: { positions: [0, 0, 0], indices: [], uvs: [] }, collision: 'static' as never }, { desc: { positions: [0, 0, 0], indices: [], uvs: [] }, collision: 'staticHull' as never }])
    expect(parts.map((p) => p.collision)).toEqual(['box', 'hull'])
  })

  it('an author writing role is told the new words; the behavior fields are checked', () => {
    const fields = (links: Record<string, unknown>[]): string[] => validatePartPackage(stored({ geometry: rig(links) })).map((p) => p.field).sort()
    const box = { kind: 'box', size: [1, 1, 1] }
    expect(fields([{ name: 'a', shape: box, offset: at, role: 'guard' }])).toEqual(['geometry.links[0].role'])
    expect(fields([{ name: 'a', shape: box, offset: at, finish: 'shiny' }])).toEqual(['geometry.links[0].finish'])
    expect(fields([{ name: 'a', shape: box, offset: at, sideGuard: 'up' }])).toEqual(['geometry.links[0].sideGuard'])
    expect(fields([{ name: 'a', shape: { kind: 'cylinder', radius: 1, height: 1 }, offset: at, sideRail: 'left' }])).toEqual(['geometry.links[0].sideRail'])
    expect(fields([{ name: 'a', shape: box, offset: at, sideGuard: 'left', sideRail: 'left' }])).toEqual(['geometry.links[0].sideRail'])
    expect(fields([{ name: 'a', shape: { kind: 'cylinder', radius: 1, height: 1 }, offset: at, notchable: true }])).toEqual(['geometry.links[0].notchable'])
    expect(fields([{ name: 'a', shape: box, offset: at, finish: 'guard', sideGuard: 'left', bed: true }, { name: 'b', shape: box, offset: at, finish: 'deck', notchable: true }])).toEqual([])
    // one finish vocabulary for a link and a drawn submesh (partApi Finish)
    expect(fields([{ name: 'a', shape: box, offset: at, finish: 'gapfill' }, { name: 'b', shape: box, offset: at, finish: 'mesh' }])).toEqual([])
  })

  it('bounds say their own vertical extent, and the format 3 words for it are refused', () => {
    const fields = (geometry: Record<string, unknown>): string[] => validatePartPackage(stored({ geometry })).map((p) => p.field).sort()
    expect(fields({ kind: 'drawn', bounds: { length: 1, width: 1, height: 1 } })).toEqual(['geometry.bounds', 'geometry.bounds.height'])
    expect(fields({ kind: 'drawn', bounds: { length: 1, width: 1, top: 1, bottom: 2 } })).toEqual(['geometry.bounds.bottom'])
    // an off-centre box and param-driven fields (PartBounds.centerX / centerZ / params)
    expect(fields({ kind: 'drawn', bounds: { length: 1, width: 1, top: 1, centerZ: -0.4, params: [{ field: 'width', param: 'stroke', add: 0.6 }] } })).toEqual([])
    expect(fields({ kind: 'drawn', bounds: { length: 1, width: 1, top: 1, centerX: 'a', params: [{ field: 'depth', param: 'stroke' }, { field: 'top', param: '' }] } })).toEqual(
      ['geometry.bounds.centerX', 'geometry.bounds.params[0].field', 'geometry.bounds.params[1].param'],
    )
    expect(fields({ kind: 'cargo', cargoKind: 'box', bounds: { length: 1, width: 1, height: 1 } })).toEqual(['geometry.bounds', 'geometry.size'])
  })

  it('snap.edges is read as snap.tile in a snap a stored script still declares, and refused in a manifest', () => {
    const tile = { group: 'floorMarking', lengthParam: 'length', widthParam: 'width', cornerFlush: true }
    expect(canonicalSnap({ edges: tile })).toEqual({ tile })
    const current = { tile }
    expect(canonicalSnap(current)).toBe(current) // nothing to change: the same object
    const fields = validatePartPackage(stored({ snap: { edges: tile } })).map((p) => p.field)
    expect(fields).toEqual(['snap.edges'])
  })

  it("a stored behavior's geometry() still returning lamp + emissive is read as lamps", () => {
    const desc = { positions: [0, 0, 0], indices: [], uvs: [] }
    const [lit, white, current] = canonicalMeshParts([
      { desc, lamp: 'cap', emissive: [1, 0, 0], colorParam: 'c' } as never,
      { desc, lamp: 'led' } as never,
      { desc, lamps: [{ name: 'x', emissive: [0, 1, 0] }] },
    ])
    expect(lit).toEqual({ desc, lamps: [{ name: 'cap', emissive: [1, 0, 0] }], colorParam: 'c' })
    expect(white).toEqual({ desc, lamps: [{ name: 'led', emissive: [1, 1, 1] }] }) // format 3's default lit colour
    expect(current).toEqual({ desc, lamps: [{ name: 'x', emissive: [0, 1, 0] }] })
  })

  it("a stored behavior's geometry() still returning role is read as finish, and a guard wall as a side guard", () => {
    const wall = (z: number) => ({ positions: [0, 0, z - 0.01, 1, 1, z + 0.01], indices: [], uvs: [] })
    const [left, right, lip, bed] = canonicalMeshParts([
      { desc: wall(-0.5), role: 'guard', collision: 'static' } as never,
      { desc: wall(0.5), role: 'guard', collision: 'box' } as never,
      { desc: wall(0.5), role: 'guard' } as never,
      { desc: wall(0), role: 'belt' } as never,
    ])
    expect(left).toMatchObject({ finish: 'guard', collision: 'box', sideGuard: 'left' })
    expect(right).toMatchObject({ finish: 'guard', collision: 'box', sideGuard: 'right' })
    expect(lip).toEqual({ desc: wall(0.5), finish: 'guard' }) // no collider: nothing to merge
    expect(bed).toEqual({ desc: wall(0), finish: 'belt' })
  })
})

describe('format 4 -> 5: a beam names its params', () => {
  const v4 = (over: Record<string, unknown>): Record<string, unknown> => stored({ format: 4, ...over })
  const eye = (beam: Record<string, unknown>) => ({ kind: 'rig', joints: [], bounds: { length: 1, width: 1, top: 1 }, links: [
    { name: 'body', shape: { kind: 'box', size: [0.1, 0.1, 0.1] }, offset: [0, 0, 0] },
    { name: 'lens', shape: { kind: 'frame' }, offset: [0, 0, 0.05], beam },
  ] })
  const sensorParams = { maxRange: { type: 'number', default: 2 }, showBeam: { type: 'boolean', default: true } }
  const beamOf = (raw: Record<string, unknown>) => (upgradeStoredPackage(raw).pkg.geometry as { links: { beam?: unknown }[] }).links[1]!.beam

  it("a beam that relied on the maxRange / showBeam names says them; the part's other links are untouched", () => {
    const raw = v4({ params: sensorParams, geometry: eye({ range: 10, tint: 'hit' }) })
    const { pkg, repairs } = upgradeStoredPackage(raw)
    const links = (pkg.geometry as { links: unknown[] }).links
    expect(links[1]).toMatchObject({ beam: { range: 10, tint: 'hit', rangeParam: 'maxRange', showParam: 'showBeam' } })
    expect(links[0]).toBe((raw.geometry as { links: unknown[] }).links[0])
    expect(repairs.some((r) => r.includes('lens') && r.includes('maxRange'))).toBe(true)
    expect(validatePartPackage(pkg)).toEqual([])
  })

  it("a beam that already names a range param keeps it (format 4's rangeParam outranked the name)", () => {
    expect(beamOf(v4({ params: { ...sensorParams, width: { type: 'number', default: 1 } }, geometry: eye({ range: 1, rangeParam: 'width' }) }))).toEqual({ range: 1, rangeParam: 'width', showParam: 'showBeam' })
  })

  it('names only what the part has, and only a param of the type the host read', () => {
    expect(beamOf(v4({ params: { showBeam: { type: 'boolean', default: false } }, geometry: eye({ range: 2 }) }))).toEqual({ range: 2, showParam: 'showBeam' })
    expect(beamOf(v4({ params: { maxRange: { type: 'string', default: 'far' } }, geometry: eye({ range: 2 }) }))).toEqual({ range: 2 })
  })

  it('a part with neither name comes through as the same object', () => {
    const raw = v4({ params: { reach: { type: 'number', default: 1 } }, geometry: eye({ range: 2 }) })
    expect(upgradeStoredPackage(raw).pkg.geometry).toBe(raw.geometry)
  })
})

describe('PACKAGE_UPGRADES', () => {
  // A bump without its step would make every document saved before it fail to load. This is the tripwire.
  it('has a step from every format it carries forward, and none outside them', () => {
    for (let f = OLDEST_PACKAGE_FORMAT; f < PACKAGE_FORMAT; f++) expect(PACKAGE_UPGRADES[f], `no upgrade from format ${f}`).toBeTypeOf('function')
    for (const k of Object.keys(PACKAGE_UPGRADES)) {
      expect(Number(k)).toBeLessThan(PACKAGE_FORMAT)
      expect(Number(k)).toBeGreaterThanOrEqual(OLDEST_PACKAGE_FORMAT)
    }
  })
})
