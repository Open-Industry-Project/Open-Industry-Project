import { afterEach, expect, it, onTestFinished } from 'vitest'
import { corners } from '../../core/geometry/affine'
import { evalPartGeometry } from '../../core/geometry/geometryEval'
import { PACKAGE_FORMAT } from '../../core/parts/partPackage'
import { clearPackages, registerPackage } from '../../core/parts/partRegistry'
import { instantiatePartScript } from '../../core/parts/partScript'
import { linkHalfExtents, resolvedOffset } from '../../core/rig/rigPose'
import { findSnap } from '../../core/snap/snapFeatures'
import { examplePart, type RigGeo } from '../parts/examplePart'
import { partOf, testFactory } from './fixture'

afterEach(clearPackages)

it('replaces the stair landing with a clear, framed deck opening and restores both after separation', () => {
  for (const id of ['oip.platform', 'oip.stairs']) {
    const { head, behavior, geometry, materials, assets } = examplePart(id)
    const { def, error } = instantiatePartScript(behavior)
    if (!def?.params) throw new Error(id + ' could not load its parameters. ' + error)
    registerPackage({ format: PACKAGE_FORMAT, ...head, params: def.params, behavior, geometry, materials, assets })
  }
  const f = testFactory()
  onTestFinished(f.dispose)
  const deck = partOf('oip.platform', { length: 4, width: 4, height: 2, showRailings: true }, 'deck')
  deck.position = [0, 2, 0]
  const width = 1.2
  const stairs = partOf('oip.stairs', { width, numSteps: 11, showHandrails: true }, 'stairs')
  stairs.position = [9, 0, 0.2]
  stairs.rotationY = Math.PI
  const snap = findSnap(stairs, { position: [4.8, 0, 0.2], rotationY: Math.PI }, [deck])
  if (!snap) throw new Error('Stairs did not snap to the deck')
  const joined = { ...stairs, ...snap.pose, params: { ...stairs.params, ...snap.paramOverrides } }
  const z = snap.junction.z
  const stairLinks = () => f.machine(stairs.id).slots.map(({ piece }) => piece.link)
  const edge = (name: string) => f.machine(deck.id).slots
    .filter(({ piece }) => piece.link?.startsWith(name))
    .map(({ slot, piece }) => {
      const zs = corners(slot.model, piece.mesh.min, piece.mesh.max).map(p => p[2])
      return { lo: Math.min(...zs), hi: Math.max(...zs) }
    })
  const landing = ['landing', 'landLegL', 'landLegR']
  const barrier = ['railTopXP', 'railMidXP', 'toeXP', 'wallXP']
  const checkSeparate = () => {
    expect(stairLinks()).toEqual(expect.arrayContaining(landing))
    for (const link of barrier) expect(edge(link).some(({ lo, hi }) => lo < z && hi > z), link).toBe(true)
  }

  f.sync(deck, stairs)
  checkSeparate()
  f.sync(deck, joined)
  for (const link of landing) expect(stairLinks()).not.toContain(link)
  const treads = f.machine(stairs.id).slots.filter(({ piece }) => piece.link === 'tread')
  const top = Math.max(...treads.flatMap(({ slot, piece }) => corners(slot.model, piece.mesh.min, piece.mesh.max).map(p => p[1])))
  expect(top).toBeCloseTo(deck.position[1], 2)
  for (const link of barrier) {
    const spans = edge(link)
    expect(Math.max(...spans.filter(s => s.lo < z).map(s => s.hi)), link).toBeCloseTo(z - width / 2, 3)
    expect(Math.min(...spans.filter(s => s.hi > z).map(s => s.lo)), link).toBeCloseTo(z + width / 2, 3)
  }
  for (const link of ['postXP', 'shoeXP']) {
    const centers = edge(link).map(({ lo, hi }) => (lo + hi) / 2)
    expect(Math.max(...centers.filter(c => c <= z)), link).toBeCloseTo(z - width / 2, 3)
    expect(Math.min(...centers.filter(c => c >= z)), link).toBeCloseTo(z + width / 2, 3)
  }

  f.sync({ ...deck, params: { ...deck.params, showRailings: false } }, joined)
  expect(edge('shoeXP')).toHaveLength(0)
  expect(edge('wallXP')).toHaveLength(0)
  expect(stairLinks()).toEqual(expect.arrayContaining(['headPostL', 'headPostR']))
  f.sync(deck, stairs)
  checkSeparate()
})

it('seats the platform railing shoes on the beam flanges even without the middle supports', () => {
  const { geometry: geo, behavior } = examplePart<RigGeo>('oip.platform')
  const byName = (n: string) => geo.links.find((l) => l.name === n)!
  const DECK_THICK = 0.006
  const params = { length: 5, width: 3, height: 2, showSupports: false, showRailings: true }
  const steel = evalPartGeometry(behavior, params)!.find(m => m.colorParam === 'color')!
  const positions = Array.from(steel.desc.positions)
  for (const tag of ['XP', 'XN', 'ZP', 'ZN']) {
    const post = byName('post' + tag), shoe = byName('shoe' + tag)
    expect(post.colorParam).toBe('railColor')
    expect(shoe.colorParam).toBe('color')
    expect(shoe.onEdge).toBe(post.onEdge)
    expect(shoe.array).toEqual(post.array)
    expect(shoe.showParam).toBe(post.showParam)
    const axis = tag[0] === 'X' ? 0 : 2
    const sign = tag[1] === 'P' ? 1 : -1
    const c = resolvedOffset(shoe.offset, shoe.offsetParams, params)
    const half = linkHalfExtents(shoe, params)
    const bottom = c[1] - half[1]
    expect(bottom).toBeCloseTo(-DECK_THICK, 6)
    const rim = positions.filter((_, i) => i % 3 === axis && Math.abs(positions[i - axis + 1]! - bottom) < 1e-6)
    expect(Math.max(...rim.map(v => sign * v))).toBeCloseTo(sign * c[axis] + half[axis], 6)
  }
})
