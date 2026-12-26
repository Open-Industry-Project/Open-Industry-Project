import { fromTRS, mul } from '../../core/geometry/affine'
import { qFromAxisAngle, type Vec3 } from '../../core/rig/rigPose'
import { Gait, HIP, NECK, SHIN, THIGH, UPPER_ARM, type FigurePose } from './gait'
import { mesh, type Mesh } from './mesh'
import type { Target } from './piece'
import { CAST, finish, FRONT, RECEIVE, rgb, TINT } from './surface'
import type { Instance, SceneTable } from './table'

/** The figure's height in boots and a hard hat, metres: an average adult, with the eyes near PILOT_EYE_HEIGHT.
 *  Standing, it fits inside the walking body's radius (walkSettings.ts RADIUS), so what clears its sides clears the
 *  body. */
export const FIGURE_HEIGHT = 1.79

/** the vest and hat of the person at this screen, in third person. Other people wear their own colour. */
export const HI_VIS = '#c8e02a'

const SKIN = rgb('#b98f74')
const GLASSES = rgb('#56656e')
const SHIRT = rgb('#33465c')
const TROUSERS = rgb('#2b3442')
const GLOVE = rgb('#4a4d50')
const BOOT = rgb('#3b2e25')
const SOLE = rgb('#17181a')
const REFLECTIVE = rgb('#dfe4e6')

/** A cross-section: its height, half width, half depth and depth offset. */
type Section = readonly [y: number, rx: number, rz: number, cz?: number]
type Paint = Vec3 | ((y: number, angle: number) => Vec3)

const AROUND = 32
const STEPS = 4

interface Shape { positions: number[]; normals: number[]; colors: number[] }

/** Skin a smooth surface over cross-sections. `square` above 2 flattens their sides. An angle of 0 faces forward.
 *  Each face has one colour, so a painted edge stays sharp. `forward` lays the surface along -Z, with depth as height. */
function loft(out: Shape, sections: readonly Section[], paint: Paint, { square = 2, x = 0, forward = false } = {}) {
  const n = sections.length
  const get = (i: number, k: number) => sections[Math.max(0, Math.min(n - 1, i))]![k] ?? 0
  const rows: Vec3[][] = []
  for (let s = 0; s <= (n - 1) * STEPS; s++) {
    const i = Math.min(n - 2, Math.floor(s / STEPS)), t = s / STEPS - i
    const [y, rx, rz, cz] = [0, 1, 2, 3].map((k) => {
      const [a, b, c, d] = [get(i - 1, k), get(i, k), get(i + 1, k), get(i + 2, k)]
      return b + t * (c - a + t * (2 * a - 5 * b + 4 * c - d + t * (3 * (b - c) + d - a))) / 2
    }) as [number, number, number, number]
    rows.push(Array.from({ length: AROUND }, (_, j) => {
      const angle = j / AROUND * Math.PI * 2, c = Math.sin(angle), f = -Math.cos(angle)
      const k = (Math.abs(c) ** square + Math.abs(f) ** square) ** (-1 / square)
      return [x + Math.max(1e-4, rx) * c * k, y, cz + Math.max(1e-4, rz) * f * k]
    }))
  }
  const up = Math.sign(sections[n - 1]![0] - sections[0]![0])
  const normal = (s: number, j: number): Vec3 => {
    const a = rows[Math.max(0, s - 1)]![j]!, b = rows[Math.min(rows.length - 1, s + 1)]![j]!
    const p = rows[s]![(j + AROUND - 1) % AROUND]!, q = rows[s]![(j + 1) % AROUND]!
    const t = [b[0] - a[0], b[1] - a[1], b[2] - a[2]] as const, r = [q[0] - p[0], q[1] - p[1], q[2] - p[2]] as const
    // around and then up: with the angle turning from forward to the right, their product points out
    const m: Vec3 = [r[1] * t[2] - r[2] * t[1], r[2] * t[0] - r[0] * t[2], r[0] * t[1] - r[1] * t[0]]
    const l = Math.hypot(...m)
    if (s === 0 || s === rows.length - 1 || l < 1e-12) return [0, s ? up : -up, 0]
    return [-up * m[0] / l, -up * m[1] / l, -up * m[2] / l]
  }
  const put = (v: Vec3, to: number[]) => forward ? to.push(v[0], v[2], -v[1]) : to.push(...v)
  for (let s = 0; s < rows.length - 1; s++) for (let j = 0; j < AROUND; j++) {
    const k = (j + 1) % AROUND
    const mid = (rows[s]![j]![1] + rows[s + 1]![j]![1]) / 2
    const turn = (j + 0.5) / AROUND * Math.PI * 2
    const color = typeof paint === 'function' ? paint(mid, turn > Math.PI ? turn - Math.PI * 2 : turn) : paint
    const quad = [[s, j], [s, k], [s + 1, k], [s, j], [s + 1, k], [s + 1, j]] as const
    for (const [a, b] of up > 0 ? [...quad].reverse() : quad) {
      put(rows[a]![b]!, out.positions)
      put(normal(a, b), out.normals)
      out.colors.push(...color)
    }
  }
}

function shape(build: (s: Shape) => void): Mesh {
  const s: Shape = { positions: [], normals: [], colors: [] }
  build(s)
  return mesh(s)
}

const once = (build: (s: Shape) => void) => {
  let made: Mesh | undefined
  return () => made ??= shape(build)
}

// Each piece has its joint at the origin and hangs down or stands up from it (gait.ts).
const hips = once((s) => loft(s, [
  [-0.13, 0.001, 0.001], [-0.115, 0.09, 0.075], [-0.06, 0.155, 0.112], [0.01, 0.163, 0.118], [0.05, 0.15, 0.112], [0.1, 0.13, 0.104], [0.13, 0.08, 0.07],
], TROUSERS, { square: 2.3 }))

const thigh = once((s) => loft(s, [
  [0.045, 0.001, 0.001], [0.035, 0.04, 0.045], [0, 0.072, 0.085], [-0.1, 0.081, 0.092], [-0.26, 0.067, 0.074, -0.004],
  [-THIGH, 0.056, 0.063, -0.004], [-THIGH - 0.045, 0.036, 0.042], [-THIGH - 0.06, 0.001, 0.001],
], TROUSERS))

const shin = once((s) => loft(s, [
  [0.05, 0.001, 0.001], [0.035, 0.04, 0.045], [0, 0.056, 0.063, -0.002], [-0.12, 0.058, 0.066, 0.01], [-0.26, 0.053, 0.06, 0.006],
  [-SHIN + 0.05, 0.057, 0.064, 0.002], [-SHIN + 0.02, 0.058, 0.066], [-SHIN + 0.018, 0.001, 0.001],
], TROUSERS))

const boot = once((s) => {
  loft(s, [[0.1, 0.001, 0.001], [0.09, 0.045, 0.052], [0.02, 0.046, 0.055], [-0.03, 0.046, 0.06, -0.005], [-0.05, 0.001, 0.001]], BOOT)
  const foot: Section[] = [
    [-0.085, 0.001, 0.001, -0.05], [-0.078, 0.032, 0.03, -0.05], [-0.05, 0.043, 0.045, -0.035], [0.02, 0.046, 0.055, -0.026],
    [0.09, 0.049, 0.042, -0.038], [0.15, 0.048, 0.034, -0.046], [0.18, 0.036, 0.028, -0.052], [0.19, 0.001, 0.001, -0.055],
  ]
  loft(s, foot, BOOT, { square: 2.8, forward: true })
  loft(s, foot.map(([z, rx, rz]) => [z * 1.03, rx > 0.01 ? rx + 0.004 : rx, Math.min(rz, 0.012), -0.078]), SOLE, { square: 5, forward: true })
})

const upperArm = once((s) => loft(s, [
  [0.04, 0.001, 0.001], [0.034, 0.026, 0.03], [0.005, 0.05, 0.055], [-0.06, 0.053, 0.058], [-0.17, 0.045, 0.049],
  [-UPPER_ARM, 0.041, 0.044], [-UPPER_ARM - 0.035, 0.022, 0.024], [-UPPER_ARM - 0.042, 0.001, 0.001],
], SHIRT))

const forearm = once((s) => {
  loft(s, [[0.04, 0.001, 0.001], [0.03, 0.028, 0.03], [0, 0.041, 0.044], [-0.08, 0.041, 0.043], [-0.2, 0.034, 0.036], [-0.225, 0.034, 0.036], [-0.227, 0.001, 0.001]], SHIRT)
  loft(s, [
    [-0.19, 0.001, 0.001], [-0.2, 0.026, 0.03], [-0.25, 0.025, 0.034], [-0.3, 0.022, 0.044, -0.003], [-0.345, 0.02, 0.042, -0.006],
    [-0.385, 0.017, 0.033, -0.01], [-0.405, 0.01, 0.018, -0.012], [-0.41, 0.001, 0.001, -0.012],
  ], GLOVE)
  loft(s, [[-0.25, 0.001, 0.001, -0.025], [-0.26, 0.012, 0.013, -0.034], [-0.3, 0.012, 0.013, -0.052], [-0.33, 0.009, 0.01, -0.058], [-0.338, 0.001, 0.001, -0.058]], GLOVE)
})

/** the parts in the person's colour, one mesh for each colour in use */
const dressed = new Map<string, { torso: Mesh; head: Mesh }>()
function dress(color: string) {
  let made = dressed.get(color)
  if (made) return made
  const own = rgb(color)
  const vest: Paint = (y, angle) => {
    const h = y + HIP
    if (h > 1.03 && h < 1.085) return REFLECTIVE
    const across = Math.abs(Math.abs(angle) > Math.PI / 2 ? Math.PI - Math.abs(angle) : Math.abs(angle))
    if (h > 1.085 && across > 0.58 && across < 0.99) return REFLECTIVE
    // the armholes: the shoulder under the vest is the sleeve's colour, so the arm grows out of it
    if (across > 1.12 && h > 1.27) return SHIRT
    return h > 1.455 ? SHIRT : own
  }
  const part = (list: readonly Section[], from: number): Section[] => list.map(([y, ...rest]) => [y - from, ...rest])
  made = {
    torso: shape((s) => {
      loft(s, part([
        [0.957, 0.001, 0.001], [0.96, 0.17, 0.126], [0.985, 0.176, 0.132], [1.03, 0.172, 0.128], [1.085, 0.169, 0.124], [1.17, 0.176, 0.128, -0.002],
        [1.27, 0.19, 0.134, -0.004], [1.35, 0.202, 0.126], [1.395, 0.208, 0.106, 0.004], [1.432, 0.155, 0.086, 0.008], [1.46, 0.09, 0.07, 0.008],
        [1.485, 0.065, 0.062, 0.006], [1.49, 0.001, 0.001],
      ], HIP), vest, { square: 2.4 })
    }),
    head: shape((s) => {
      loft(s, part([[1.45, 0.001, 0.001], [1.452, 0.056, 0.054, 0.008], [1.5, 0.047, 0.047, 0.002], [1.57, 0.046, 0.05, 0.006], [1.6, 0.001, 0.001]], NECK), SKIN)
      loft(s, part([
        [1.508, 0.001, 0.001, -0.045], [1.512, 0.026, 0.026, -0.05], [1.532, 0.045, 0.05, -0.036], [1.56, 0.062, 0.083, -0.01], [1.612, 0.072, 0.094, -0.004],
        [1.63, 0.075, 0.097], [1.68, 0.076, 0.098, 0.003], [1.72, 0.066, 0.085, 0.004], [1.745, 0.001, 0.001],
      ], NECK), (y, angle) => y + NECK > 1.612 && y + NECK < 1.63 && Math.abs(angle) < 1.3 ? GLASSES : SKIN)
      loft(s, part([[1.53, 0.001, 0.001, -0.09], [1.55, 0.001, 0.001, -0.09], [1.568, 0.014, 0.018, -0.094], [1.582, 0.011, 0.015, -0.094], [1.605, 0.005, 0.006, -0.094], [1.61, 0.001, 0.001, -0.094]], NECK), SKIN)
      // the hat: a brim with a peak in front, then the shell
      loft(s, part([
        [1.664, 0.001, 0.001], [1.662, 0.09, 0.11], [1.656, 0.112, 0.15, -0.022], [1.661, 0.116, 0.155, -0.024], [1.668, 0.11, 0.146, -0.02],
        [1.674, 0.099, 0.121, 0.001], [1.7, 0.097, 0.119, 0.003], [1.745, 0.081, 0.1, 0.004], [1.775, 0.05, 0.063, 0.004], [FIGURE_HEIGHT, 0.001, 0.001, 0.004],
      ], NECK), own)
    }),
  }
  dressed.set(color, made)
  return made
}

/** The figure's pieces, in the order `matrices` lists a pose. */
export const pieces = (color: string): Mesh[] => {
  const { torso, head } = dress(color)
  return [head, torso, hips(), thigh(), thigh(), shin(), shin(), boot(), boot(), upperArm(), upperArm(), forearm(), forearm()]
}
export const matrices = (p: FigurePose) =>
  [p.head, p.torso, p.hips, ...p.thighs, ...p.shins, ...p.boots, ...p.arms, ...p.forearms]

/** A site worker standing in the scene, who walks when moved. */
export class Figure {
  private readonly slots: Instance<Target>[]
  readonly gait = new Gait()

  constructor(private readonly table: SceneTable<Target>, readonly color: string) {
    this.slots = pieces(color).map((m) => table.add({ ignorePick: true }, m, finish('#ffffff', FRONT | CAST | RECEIVE | TINT)))
  }

  get visible() { return this.slots[0]!.visible }

  /** Stand the figure with its feet at `position`, facing `yaw`. */
  place(position: Vec3, yaw: number, look = 0) {
    const root = fromTRS(position, qFromAxisAngle([0, 1, 0], yaw), [1, 1, 1])
    matrices(this.gait.pose(look)).forEach((m, i) => this.table.move(this.slots[i]!, mul(root, m)))
  }

  show(on: boolean) { for (const s of this.slots) this.table.show(s, on) }
  remove() { for (const s of this.slots) this.table.remove(s) }
}
