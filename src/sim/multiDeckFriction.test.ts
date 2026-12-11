import initJolt from 'jolt-physics'
import { afterEach, describe, expect, it } from 'vitest'
import { clearPackages } from '../core/parts/partRegistry'
import type { RigLink } from '../core/parts/partPackage'
import { validateScene } from '../core/scene/scene'
import { SCENE_VERSION } from '../core/types'
import { buildPackage } from './buildPackage'
import type { PackageManifest } from './buildPackage'
import { SimWorld } from './world'

// A box resting on several conveying bodies at once: a bed of small belts, each a body of its own.
//
// The solver decides how the box's weight is split between the bodies under it, and that split is not unique. With
// friction limited by it, a box turned while it sped up on belts that all ran alike, and kept to the slow belt of a
// speed step until most of it was on the fast one. The engine now shares the weight by a planar pressure field over
// the overlap areas (FRICTION_AT_PRESSURE_CENTER, conveyorContacts.ts), and drops the contact a corner makes with
// the next belt's edge (SEAM_EDGE_NORMAL_COS).
//
// Each case is checked against a reference: a rigid box on the same speed field, its weight spread as a plane over
// its footprint, Coulomb friction on every patch against the belt under that patch.

const Jolt = await initJolt()
const LANES = 8
const ROWS = 8
const LENGTH = 2.4
const WIDTH = 1.6
const CL = LENGTH / ROWS
const CW = WIDTH / LANES
const MU = 0.59 // a carton on a belt
const HZ = 60
const BED_Y = 1

const links: RigLink[] = []
for (let k = 0; k < LANES; k++) {
  links.push({
    name: 'lane' + k,
    shape: { kind: 'frame' },
    offset: [0, -0.05, (k - (LANES - 1) / 2) * CW],
    collision: { box: [CL, 0.1, CW] },
    conveys: true,
    array: { pitch: { axis: 0, spanParam: 'length', pitch: CL }, posable: true },
  })
}
const manifest: PackageManifest = {
  id: 'acme.belt-grid',
  name: 'Belt Grid',
  category: 'Equipment',
  conveyor: { surface: 'belt', speedParam: 'a' },
  geometry: { kind: 'rig', links, joints: [], bounds: { length: LENGTH, width: WIDTH, top: 0.1 } },
}
// the speed of each quarter of the bed: a (x<0, z<0), b (x<0, z>=0), c (x>=0, z<0), d (x>=0, z>=0)
const source = `definePart({ params: { length: { type: 'number', default: ${LENGTH}, min: 0.5, max: 10 }, a: { type: 'number', default: 0 }, b: { type: 'number', default: 0 }, c: { type: 'number', default: 0 }, d: { type: 'number', default: 0 } },
  step(ctx){ const p = ctx.params
    for (let k = 0; k < ${LANES}; k++) for (let r = 0; r < ${ROWS}; r++) {
      const x = (r - ${(ROWS - 1) / 2}) * ${CL}, z = (k - ${(LANES - 1) / 2}) * ${CW}
      ctx.setSurfaceSpeed(x < 0 ? (z < 0 ? p.a : p.b) : (z < 0 ? p.c : p.d), 'lane' + k, r)
    } } })`

type Speeds = { a: number; b: number; c: number; d: number }
type Box = { x: number; z: number; yaw: number; L: number; W: number; H: number; m: number }
const BOX: Box = { x: -0.8, z: 0.03, yaw: 0, L: 0.4, W: 0.3, H: 0.2, m: 5 }
const DEG = 180 / Math.PI

/** the box after `seconds` on the bed: where it is, how far it turned, and the most it left the surface by (m) */
function ride(q: Speeds, box: Box, seconds: number, modelOff = false): { x: number; turned: number; hop: number } {
  const g = globalThis as { __oipNoPressureCenter?: boolean }
  g.__oipNoPressureCenter = modelOff
  try {
    clearPackages()
    const pkg = buildPackage(manifest, source)
    const res = validateScene({ version: SCENE_VERSION, packages: [pkg], parts: [{ id: 'g', type: 'part', packageId: pkg.id, position: [0, BED_Y, 0], rotationY: 0, params: { length: LENGTH, ...q } }] })
    if (!res.ok) throw new Error('scene')
    const w = new SimWorld(Jolt, res.scene)
    w.spawnBoxAt(box.x, BED_Y + box.H / 2 + 0.001, box.z, box.L / 2, box.H / 2, box.W / 2, box.yaw, box.m)
    let hop = 0
    let f = w.frame()
    const steps = Math.round(seconds * HZ)
    for (let i = 0; i < steps; i++) {
      w.step()
      f = w.frame()
      if (i > 10) hop = Math.max(hop, Math.abs(f.positions[1]! - BED_Y - box.H / 2))
    }
    const [qx, qy, qz, qw] = [f.quats[0]!, f.quats[1]!, f.quats[2]!, f.quats[3]!]
    const yaw = Math.atan2(-2 * (qx * qz - qw * qy), 1 - 2 * (qy * qy + qz * qz))
    const out = { x: f.positions[0]!, turned: (yaw - box.yaw) * DEG, hop }
    w.dispose()
    return out
  } finally {
    g.__oipNoPressureCenter = false
  }
}

/** the reference model's box after `seconds` */
function reference(q: Speeds, box: Box, seconds: number): { x: number; turned: number } {
  const G = 9.81
  const N = 24
  const inertia = (box.m * (box.L * box.L + box.W * box.W)) / 12
  const patch = (MU * box.m * G) / (N * N)
  let { x, z, yaw } = box
  let vx = 0
  let vz = 0
  let spin = 0
  let cpx = 0 // the centre of pressure, in the box's own frame
  let cpz = 0
  const dt = 1 / 4000
  const surface = (px: number, pz: number): number => (Math.abs(px) > LENGTH / 2 || Math.abs(pz) > WIDTH / 2 ? NaN : px < 0 ? (pz < 0 ? q.a : q.b) : pz < 0 ? q.c : q.d)
  const weight = new Array<number>(N * N).fill(0)
  for (let t = 0; t < seconds; t += dt) {
    const c = Math.cos(yaw)
    const s = Math.sin(yaw)
    let total = 0
    for (let i = 0; i < N; i++) {
      for (let j = 0; j < N; j++) {
        const lx = ((i + 0.5) / N - 0.5) * box.L
        const lz = ((j + 0.5) / N - 0.5) * box.W
        const w = Math.max(0, 1 + (12 * cpx * lx) / (box.L * box.L) + (12 * cpz * lz) / (box.W * box.W))
        weight[i * N + j] = w
        total += w
      }
    }
    let fx = 0
    let fz = 0
    let torque = 0
    for (let i = 0; i < N; i++) {
      for (let j = 0; j < N; j++) {
        const lx = ((i + 0.5) / N - 0.5) * box.L
        const lz = ((j + 0.5) / N - 0.5) * box.W
        // the box's +X is (cos, 0, -sin) in the world, its +Z is (sin, 0, cos)
        const rx = lx * c + lz * s
        const rz = -lx * s + lz * c
        const belt = surface(x + rx, z + rz)
        if (Number.isNaN(belt)) continue
        const ux = vx + spin * rz - belt
        const uz = vz - spin * rx
        const k = (-patch * weight[i * N + j]! * N * N) / total / Math.max(Math.hypot(ux, uz), 0.01)
        fx += k * ux
        fz += k * uz
        torque += rz * k * ux - rx * k * uz
      }
    }
    // friction acts half the box's height below its centre of mass, so the weight bears the other way
    cpx = (-(box.H / 2) * (fx * c - fz * s)) / (box.m * G)
    cpz = (-(box.H / 2) * (fx * s + fz * c)) / (box.m * G)
    vx += (fx / box.m) * dt
    vz += (fz / box.m) * dt
    spin += (torque / inertia) * dt
    x += vx * dt
    z += vz * dt
    yaw += spin * dt
  }
  return { x, turned: (yaw - box.yaw) * DEG }
}

describe('a box on a bed of separate belts', () => {
  afterEach(() => clearPackages())

  // how far the box turns on belts that all run alike depends on where it stands over the seams, so several places
  const STARTS = [0, 0.35, 0.8].flatMap((yaw) => [0.03, 0.07].map((z) => ({ ...BOX, yaw, z })))
  const ALIKE = { a: 2, b: 2, c: 2, d: 2 }

  it('speeds up without turning or hopping when every belt runs alike', () => {
    for (const box of STARTS) {
      const at = `started at ${(box.yaw * DEG).toFixed(0)} deg, z ${box.z}`
      const r = ride(ALIKE, box, 0.7)
      expect(Math.abs(r.turned), at).toBeLessThan(5) // measured 0.2 to 2.9
      expect(r.hop, at).toBeLessThan(0.0015) // measured 0.3 to 0.5 mm
    }
  })

  it('crosses a speed step where the reference does, turning as much', () => {
    const step = { a: 0.6, b: 0.6, c: 2, d: 2 }
    for (const yaw of [0, 0.35, 0.8, 1.2]) {
      for (const z of [0.03, 0.1]) {
        const box = { ...BOX, x: -0.5, z, yaw }
        const at = `started at ${(yaw * DEG).toFixed(0)} deg, z ${z}`
        const r = ride(step, box, 1.2)
        const ref = reference(step, box, 1.2)
        expect(Math.abs(r.x - ref.x), at).toBeLessThan(0.04) // measured within 0.02 m
        expect(Math.abs(r.turned - ref.turned), at).toBeLessThan(6) // measured within 3 deg
      }
    }
  })

  it('keeps to the slow belt far too long without the pressure model', () => {
    // measured 0.21 m against the reference's 0.28: the box leaves the slow belt when 86% of it is on the fast one
    const step = { a: 0.6, b: 0.6, c: 2, d: 2 }
    const box = { ...BOX, x: -0.5, z: 0.1 }
    expect(reference(step, box, 1.2).x - ride(step, box, 1.2, true).x).toBeGreaterThan(0.04)
  })

  it('across a moving lane and a stopped one, stays or goes by the share on each', () => {
    const lanes = { a: 1, b: 0, c: 1, d: 0 } // z < 0 runs, z >= 0 stands
    const on = (share: number): Box => ({ ...BOX, x: -0.6, W: 0.4, z: 0.2 - share * 0.4 })
    // a fifth on the moving lane: held by the stopped one
    expect(Math.abs(ride(lanes, on(0.2), 1).x - on(0.2).x)).toBeLessThan(0.03)
    // four fifths: carried off, turning a little as the stopped lane drags its edge
    const box = on(0.8)
    const r = ride(lanes, box, 1)
    const ref = reference(lanes, box, 1)
    expect(Math.abs(r.x - ref.x)).toBeLessThan(0.06) // measured 0.01 m
    expect(Math.abs(r.turned - ref.turned)).toBeLessThan(12) // measured 6 deg
  })
})
