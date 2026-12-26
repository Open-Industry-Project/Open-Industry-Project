import { describe, expect, it } from 'vitest'
import type { Hit } from '../scene/queries'
import { apply, inverse, mul } from '../../core/geometry/affine'
import { FIGURE_HEIGHT, HI_VIS, matrices, pieces } from '../scene/figure'
import { Gait } from '../scene/gait'
import { VERTEX_WORDS } from '../scene/mesh'
import { CARRY_CAUGHT, MOVE_SPEED, PILOT_EYE_HEIGHT, RADIUS, SPRINT_SPEED } from '../scene/walkSettings'
import { Walk } from './walk'

/** A person at the origin looking along -Z, the camera `boom` behind their eye, and parts at these z on the line. */
function walkWith(boom: number, at: Record<string, number>) {
  const eye = [0, PILOT_EYE_HEIGHT, boom]
  const cast = (_ray: unknown, limit: number) => Object.entries(at)
    .map(([partId, z]) => ({ partId, distance: boom - z, point: [0, PILOT_EYE_HEIGHT, z], normal: [0, 0, 1] }) as unknown as Hit)
    .filter((h) => h.distance > 0 && h.distance <= limit)
    .sort((a, b) => a.distance - b.distance)
  const nav = { camera: { eye, forward: [0, 0, -1] } }
  const walk = new Walk({} as never, nav as never, { cast } as never, {} as never, {} as never)
  ;(walk as unknown as { boom: number }).boom = boom
  return walk
}

describe('what a walking person can reach', () => {
  const parts = { behind: 1.5, near: -2, far: -4 }

  it('is the same in first and third person', () => {
    expect(walkWith(0, parts).parts()).toEqual(['near'])
    expect(walkWith(3.4, parts).parts()).toEqual(['near'])
  })
})

/** the figure's extent with this gait, over the vertices of its posed pieces */
function extent(gait: Gait) {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity]
  const poses = matrices(gait.pose())
  pieces(HI_VIS).forEach((m, i) => {
    for (let v = 0; v < m.vertices.length; v += VERTEX_WORDS) {
      const p = apply(poses[i]!, [m.vertices[v]!, m.vertices[v + 1]!, m.vertices[v + 2]!])
      for (const k of [0, 1, 2]) { min[k] = Math.min(min[k]!, p[k]!); max[k] = Math.max(max[k]!, p[k]!) }
    }
  })
  return { min, max }
}

interface Block { id: string; min: [number, number, number]; max: [number, number, number] }

/** Someone standing at the origin and facing -Z, among solid boxes. `box` is a carried box, at the pose it returns. */
function among(blocks: Block[], box?: { size: [number, number, number]; at: () => [number, number, number] }) {
  const cast = ({ origin, direction }: { origin: number[]; direction: number[] }, limit = Infinity) => blocks.flatMap((b) => {
    let near = -Infinity, far = Infinity, axis = 0
    for (const k of [0, 1, 2]) {
      const o = origin[k]!, d = direction[k]!
      if (Math.abs(d) < 1e-12) { if (o < b.min[k]! || o > b.max[k]!) return []; continue }
      const [a, c] = [(b.min[k]! - o) / d, (b.max[k]! - o) / d].sort((x, y) => x - y) as [number, number]
      if (a > near) { near = a; axis = k }
      far = Math.min(far, c)
    }
    if (near > far || near < 0 || near > limit) return []
    const normal = [0, 0, 0]
    normal[axis] = -Math.sign(direction[axis]!)
    return [{ partId: b.id, distance: near, point: origin.map((o, k) => o + direction[k]! * near), normal } as unknown as Hit]
  }).sort((a, b) => a.distance - b.distance)
  const nav = { camera: { eye: [0, PILOT_EYE_HEIGHT, 0], forward: [0, 0, -1] },
    change: (p: { eye: number[] }) => { nav.camera.eye = p.eye } }
  const cargo = { drop() {}, carry() {}, pick: () => box && { size: box.size, position: box.at() } }
  const walk = new Walk({} as never, nav as never, { cast } as never, { cargo, parts: new Map() } as never, {} as never)
  const own = walk as unknown as { input: object; pos: number[]; handlers: object; updateCamera: () => void }
  own.input = {}
  own.updateCamera = () => {}
  if (box) own.handlers = { onCarry: () => ({ frameId: 1, size: box.size, timeScale: 1 }) }
  const go = (fwd: number, strafe = 0, seconds = 2) => {
    walk.move(fwd, strafe)
    for (let i = 0; i < seconds * 60; i++) walk.tick(1 / 60)
    walk.move(0, 0)
  }
  return { walk, own, go }
}

describe('headroom', () => {
  const beam = (under: number): Block => ({ id: 'beam', min: [-5, under, -3.1], max: [5, under + 0.1, -3] })

  it('stops the person at a beam lower than they are, and says how high it is', () => {
    const { walk, own, go } = among([beam(1.5)])
    go(1)
    expect(own.pos[2]).toBeGreaterThan(-3)
    expect(own.pos[2]).toBeLessThan(-2.6)
    expect(walk.headroom).toBeCloseTo(1.5, 6)
  })

  it('lets them under one that clears the hard hat', () => {
    const { walk, own, go } = among([beam(FIGURE_HEIGHT + 0.02)])
    go(1)
    expect(own.pos[2]).toBeCloseTo(-2 * MOVE_SPEED, 1)
    expect(walk.headroom).toBeNull()
  })

  it('measures from the floor they would stand on', () => {
    // 1.9 m over the floor, and 1.65 m over the step under it
    const { walk, go } = among([beam(1.9), { id: 'step', min: [-5, 0, -8], max: [5, 0.25, -2] }])
    go(1)
    expect(walk.headroom).toBeCloseTo(1.65, 6)
  })

  it('lets them slide along it, and walk out from under one that came down on them', () => {
    const along = among([beam(1.5)])
    along.go(1, 1)
    expect(along.own.pos[0]).toBeGreaterThan(3)
    expect(along.own.pos[2]).toBeGreaterThan(-3)
    const under = among([{ id: 'door', min: [-5, 1.4, -0.5], max: [5, 1.5, 0.5] }])
    under.go(1)
    expect(under.own.pos[2]).toBeLessThan(-2)
  })
})

describe('a carried box', () => {
  const size: [number, number, number] = [0.4, 0.3, 0.3]

  it('is held against the body, higher or lower with the look', () => {
    const { walk } = among([])
    const { position } = walk.held(size)!
    expect(position[2]).toBeCloseTo(-0.55, 6)
    expect(position[2] + size[2] / 2).toBeLessThanOrEqual(-RADIUS)
    walk.look(0, 60)
    expect(walk.held(size)!.position[1]).toBeLessThan(position[1])
  })

  it('stops the person when it is caught on something, and lets them back away', () => {
    let person = { pos: [0, 0, 0] }
    // it follows the hands as far as z = -2
    const held = among([], { size, at: () => [person.pos[0]!, 1.15, Math.max(-2, person.pos[2]! - 0.55)] })
    person = held.own
    held.go(1)
    expect(held.own.pos[2]).toBeCloseTo(-2 + 0.55 - CARRY_CAUGHT, 1)
    held.go(-1, 0, 0.5)
    expect(held.own.pos[2]).toBeGreaterThan(-1)
  })

  it('lets the person walk while it is on its way to the hands', () => {
    const { own, go } = among([], { size, at: () => [0, 1, -1.5] })
    go(-1, 0, 0.2)
    expect(own.pos[2]).toBeCloseTo(0.2 * MOVE_SPEED, 1)
  })

  it('has the palms on its sides', () => {
    const gait = new Gait()
    for (let i = 0; i < 120; i++) gait.step(1 / 60, 0, 0, 0, { at: [0, 1.15, -0.55], halfWidth: 0.2, halfDepth: 0.15 })
    const palms = gait.pose().forearms.map((m) => apply(m, [0, -0.31, 0]))
    palms.forEach((p, i) => {
      expect(p[0]).toBeCloseTo(i ? 0.22 : -0.22, 1)
      expect(Math.abs(p[1]! - 1.15)).toBeLessThan(0.1)
      expect(p[2]).toBeLessThan(-0.4)
    })
  })
})

describe('the figure', () => {
  it('stands on its feet at its stated height, inside the walking body', () => {
    const { min, max } = extent(new Gait())
    expect(min[1]).toBeCloseTo(0, 2)
    expect(max[1]).toBeCloseTo(FIGURE_HEIGHT, 2)
    expect(Math.max(-min[0]!, max[0]!, -min[2]!, max[2]!)).toBeLessThanOrEqual(RADIUS)
  })

  it.each([1.4, MOVE_SPEED, SPRINT_SPEED])('keeps a planted foot where it was put at %f m/s', (speed) => {
    const gait = new Gait(), dt = 1 / 120
    let z = 0, planted = 0
    let before: number[][] = []
    for (let i = 0; i < 480; i++) {
      gait.step(dt, 0, -speed * dt, 0)
      z -= speed * dt
      // the ankle, 0.09 m up when the boot is flat on the floor
      const now = gait.pose().boots.map((m) => [m[13]!, m[14]! + z])
      if (i > 240) now.forEach(([y, at], leg) => {
        const [y0, at0] = before[leg]!
        if (y! > 0.0905 || y0! > 0.0905) return
        planted++
        expect(Math.abs(at! - at0!)).toBeLessThan(0.002)
      })
      before = now
      expect(Math.min(...now.map(([y]) => y!))).toBeGreaterThan(0.088)
    }
    expect(planted).toBeGreaterThan(20)
  })

  it('keeps the trousers inside the vest, whichever way the legs go', () => {
    const [, vest, ...legs] = pieces(HI_VIS)
    const hem = vest!.min[1]
    // how far out the vest is, by height (1 cm) and direction (10 degrees)
    const cell = (x: number, y: number, z: number) => `${Math.round(y * 100)}:${Math.round(Math.atan2(x, z) * 18 / Math.PI) % 36}`
    const out = new Map<string, number>()
    const v = vest!.vertices
    for (let t = 0; t < vest!.indices.length; t += 3) {
      const [a, b, c] = [0, 1, 2].map((k) => vest!.indices[t + k]! * VERTEX_WORDS) as [number, number, number]
      for (let i = 0; i <= 6; i++) for (let j = 0; j <= 6 - i; j++) {
        const [x, y, z] = [0, 1, 2].map((k) => v[a + k]! + (v[b + k]! - v[a + k]!) * i / 6 + (v[c + k]! - v[a + k]!) * j / 6) as [number, number, number]
        const at = cell(x, y, z)
        out.set(at, Math.max(out.get(at) ?? 0, Math.hypot(x, z)))
      }
    }
    let worst = 0, where = ''
    for (const speed of [1.4, MOVE_SPEED, SPRINT_SPEED]) for (let way = -180; way < 180; way += 45) {
      const gait = new Gait(), a = way * Math.PI / 180, dt = 1 / 30
      for (let i = 0; i < 60; i++) {
        gait.step(dt, Math.sin(a) * speed * dt, -Math.cos(a) * speed * dt, 0)
        if (i < 10) continue
        const poses = matrices(gait.pose())
        const back = inverse(poses[1]!)!
        for (const k of [0, 1, 2]) {
          const m = mul(back, poses[k + 2]!), w = legs[k]!.vertices
          for (let q = 0; q < w.length; q += VERTEX_WORDS * 3) {
            const [x, y, z] = apply(m, [w[q]!, w[q + 1]!, w[q + 2]!])
            if (y! < hem + 0.015) continue
            const by = Math.hypot(x!, z!) - (out.get(cell(x!, y!, z!)) ?? 0)
            if (by > worst) { worst = by; where = `${['hips', 'left thigh', 'right thigh'][k]} at ${speed} m/s, ${way} degrees` }
          }
        }
      }
    }
    expect(worst, where).toBeLessThan(0.004)
  })
})
