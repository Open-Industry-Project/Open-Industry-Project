import { BufferAttribute, BufferGeometry, DynamicDrawUsage, Group, InstancedBufferAttribute, InstancedMesh, Matrix4, MeshStandardMaterial, Quaternion, Vector3 } from 'three'
import { retireInstancedMesh } from '../gpuRetire'
import { dressMetals } from '../metalEnvironment'

/** chips alive at once over every tool; a slot is reused when the pool is full. Four mills cutting at once, with their
 * landed chips lying a few seconds, hold about 4 x 500. */
export const CHIP_MAX = 2400
const GRAVITY = 9.8
/** a chip's whole life (flight, then lying on the table), and the shrink away at its end (s) */
const LIFE_MIN = 1.2
const LIFE_MAX = 2.2
const FADE = 0.5
/** how long a chip that landed on the table lies there before it fades (s), so chips gather round the cut */
const REST_MIN = 4
const REST_MAX = 7
/** chips a second each tool may throw, and the most it may bank while it does not cut */
const RATE = 150
const BANK_MAX = 4
/** chips thrown per newest segment */
export const PER_CUT = 3
/** a landed chip lies this far (m) above the floor it hit, so it does not flicker into the table */
const REST_LIFT = 0.0003
/** a chip comes to rest only this near (m, in plan) where it was thrown: past the table it falls on and fades */
const REST_REACH = 0.2

/**
 * The chips of a cut as plain numbers: positions, velocities, ages, a tumble and a heat tint each, packed in the first
 * `count` slots. A chip flies until it reaches its floor (the table under the stock), then lies there still until its
 * life ends and it shrinks away. It writes the instance matrices and colours of the live ones, so the mesh is two
 * buffer uploads a frame.
 */
export class ChipPool {
  count = 0
  readonly matrices = new Float32Array(CHIP_MAX * 16)
  /** linear rgb per chip */
  readonly colors = new Float32Array(CHIP_MAX * 3)
  private readonly pos = new Float32Array(CHIP_MAX * 3)
  private readonly vel = new Float32Array(CHIP_MAX * 3)
  /** age, life, size, tumble rate */
  private readonly life = new Float32Array(CHIP_MAX * 4)
  /** tumble axis (unit) and angle */
  private readonly spin = new Float32Array(CHIP_MAX * 4)
  /** the height a chip stops at, whether it has landed (1), and where it was thrown from (x, z) */
  private readonly floor = new Float32Array(CHIP_MAX * 4)
  /** each tool's emission bank, refilled by `clock`: the bank and the clock when it was last spent */
  private readonly banks = new Map<number, { bank: number; at: number }>()
  private clock = 0
  private next = 0
  private readonly rand: () => number
  private readonly q = new Quaternion()
  private readonly m = new Matrix4()
  private readonly p = new Vector3()
  private readonly axis = new Vector3()
  private readonly s = new Vector3()

  constructor(rand: () => number = Math.random) {
    this.rand = rand
  }

  /** time passes: move, land, age and retire chips, refill the emission bank, rewrite the matrices */
  step(dt: number): void {
    this.clock += dt
    let i = 0
    while (i < this.count) {
      const l = i * 4
      const age = (this.life[l]! += dt)
      if (age >= this.life[l + 1]!) {
        this.remove(i)
        continue
      }
      if (this.floor[i * 4 + 1] === 0) {
        const v = i * 3
        this.vel[v + 1]! -= GRAVITY * dt
        this.pos[v]! += this.vel[v]! * dt
        this.pos[v + 1]! += this.vel[v + 1]! * dt
        this.pos[v + 2]! += this.vel[v + 2]! * dt
        this.spin[i * 4 + 3]! += this.life[l + 3]! * dt
        const fy = this.floor[i * 4]! + REST_LIFT
        const near = Math.hypot(this.pos[v]! - this.floor[i * 4 + 2]!, this.pos[v + 2]! - this.floor[i * 4 + 3]!) < REST_REACH
        if (near && this.pos[v + 1]! <= fy && this.vel[v + 1]! < 0) {
          // settles where it lands, as it lay
          this.pos[v + 1] = fy
          this.vel[v] = 0
          this.vel[v + 1] = 0
          this.vel[v + 2] = 0
          this.floor[i * 4 + 1] = 1
          this.life[l + 1] = Math.max(this.life[l + 1]!, age + REST_MIN + this.rand() * (REST_MAX - REST_MIN))
        }
      }
      this.write(i)
      i++
    }
  }

  /** throw chips from world point (x, y, z) of a tool of `radius`, to land at height `floorY`, as the bank allows */
  emit(x: number, y: number, z: number, radius: number, floorY = -Infinity, tool = 0): number {
    let b = this.banks.get(tool)
    if (!b) {
      // a new tool's bank has filled since the clock started
      if (this.banks.size >= 64) this.banks.clear()
      b = { bank: 0, at: 0 }
      this.banks.set(tool, b)
    }
    b.bank = Math.min(BANK_MAX, b.bank + (this.clock - b.at) * RATE)
    b.at = this.clock
    let made = 0
    for (let k = 0; k < PER_CUT && b.bank >= 1; k++) {
      b.bank -= 1
      this.spawn(x, y, z, radius, floorY)
      made++
    }
    return made
  }

  clear(): void {
    this.count = 0
    this.next = 0
    this.banks.clear()
    this.clock = 0
  }

  /** whether chip `i` has landed (for tests) */
  landed(i: number): boolean {
    return this.floor[i * 4 + 1] === 1
  }

  private spawn(x: number, y: number, z: number, radius: number, floorY: number): void {
    const r = this.rand
    // a full pool recycles slots in turn
    const i = this.count < CHIP_MAX ? this.count++ : this.next++ % CHIP_MAX
    const theta = r() * Math.PI * 2
    const out = 0.6 + r() * 1.0
    // outward along theta, a share of tangential swirl with the spindle, and up
    const swirl = out * (0.3 + r() * 0.5)
    const c = Math.cos(theta), s = Math.sin(theta)
    const v = i * 3
    this.pos[v] = x + c * radius
    this.pos[v + 1] = y
    this.pos[v + 2] = z + s * radius
    this.vel[v] = c * out - s * swirl
    this.vel[v + 1] = 0.8 + r() * 1.2
    this.vel[v + 2] = s * out + c * swirl
    const l = i * 4
    this.life[l] = 0
    this.life[l + 1] = LIFE_MIN + r() * (LIFE_MAX - LIFE_MIN)
    this.life[l + 2] = 0.6 + r() * 0.8
    this.life[l + 3] = 10 + r() * 25
    const a = this.axis.set(r() - 0.5, r() - 0.5, r() - 0.5)
    if (a.lengthSq() < 1e-6) a.set(0, 1, 0)
    a.normalize()
    this.spin[i * 4] = a.x
    this.spin[i * 4 + 1] = a.y
    this.spin[i * 4 + 2] = a.z
    this.spin[i * 4 + 3] = r() * Math.PI * 2
    this.floor[i * 4] = Math.min(floorY, y)
    this.floor[i * 4 + 2] = x
    this.floor[i * 4 + 3] = z
    this.floor[i * 4 + 1] = 0
    // bright aluminium mostly; some chips carry a faint straw or blue heat tint
    const pick = r(), amt = 0.3 + r() * 0.5, grey = 0.9 + r() * 0.1
    const tr = pick < 0.15 ? 1 : pick < 0.3 ? 0.74 : 1
    const tg = pick < 0.15 ? 0.86 : pick < 0.3 ? 0.82 : 1
    const tb = pick < 0.15 ? 0.62 : pick < 0.3 ? 1 : 1
    this.colors[v] = grey * (1 + (tr - 1) * amt)
    this.colors[v + 1] = grey * (1 + (tg - 1) * amt)
    this.colors[v + 2] = grey * (1 + (tb - 1) * amt)
    this.write(i)
  }

  /** slot i leaves: the last chip takes its place */
  private remove(i: number): void {
    const last = --this.count
    if (i === last) return
    this.pos.copyWithin(i * 3, last * 3, last * 3 + 3)
    this.vel.copyWithin(i * 3, last * 3, last * 3 + 3)
    this.colors.copyWithin(i * 3, last * 3, last * 3 + 3)
    this.life.copyWithin(i * 4, last * 4, last * 4 + 4)
    this.spin.copyWithin(i * 4, last * 4, last * 4 + 4)
    this.floor.copyWithin(i * 4, last * 4, last * 4 + 4)
    this.write(i)
  }

  private write(i: number): void {
    const l = i * 4
    // full size until the end of its life, then it shrinks away
    const left = this.life[l + 1]! - this.life[l]!
    const k = this.life[l + 2]! * Math.max(0, Math.min(1, left / FADE))
    const sp = i * 4
    this.q.setFromAxisAngle(this.axis.set(this.spin[sp]!, this.spin[sp + 1]!, this.spin[sp + 2]!), this.spin[sp + 3]!)
    this.p.set(this.pos[i * 3]!, this.pos[i * 3 + 1]!, this.pos[i * 3 + 2]!)
    this.m.compose(this.p, this.q, this.s.set(k, k, k))
    this.matrices.set(this.m.elements, i * 16)
  }
}

/**
 * One chip: a thin ribbon (0.8 x 0.3 mm) curled about one and a half turns round a 0.5 mm helix over 3 mm, the swarf
 * an end mill throws from aluminium. A closed rectangular tube along the curl, so it reads from every side.
 */
export function curlGeometry(): BufferGeometry {
  const SEG = 10
  const LEN = 0.008, RAD = 0.0018, TURNS = 1.6, W = 0.0022, T = 0.0005
  const pos: number[] = []
  const idx: number[] = []
  const tan = new Vector3(), nrm = new Vector3(), bin = new Vector3()
  for (let j = 0; j <= SEG; j++) {
    const u = j / SEG
    const a = u * TURNS * Math.PI * 2
    const ca = Math.cos(a), sa = Math.sin(a)
    const cxp = RAD * ca, cyp = (u - 0.5) * LEN, czp = RAD * sa
    // the frame along the helix: tangent, the radial direction (the thickness), and their cross (the width)
    tan.set(-RAD * sa * TURNS * Math.PI * 2, LEN, RAD * ca * TURNS * Math.PI * 2).normalize()
    nrm.set(ca, 0, sa)
    bin.crossVectors(tan, nrm).normalize()
    // the ribbon tapers at its two ends
    const taper = 0.55 + 0.45 * Math.sin(Math.PI * u)
    for (const [sn, sb] of [[-1, -1], [1, -1], [1, 1], [-1, 1]] as const) {
      pos.push(
        cxp + nrm.x * sn * T * 0.5 + bin.x * sb * W * 0.5 * taper,
        cyp + nrm.y * sn * T * 0.5 + bin.y * sb * W * 0.5 * taper,
        czp + nrm.z * sn * T * 0.5 + bin.z * sb * W * 0.5 * taper,
      )
    }
  }
  for (let j = 0; j < SEG; j++) {
    for (let s = 0; s < 4; s++) {
      const a = j * 4 + s, b = j * 4 + ((s + 1) % 4)
      const c = a + 4, d = b + 4
      idx.push(a, b, d, a, d, c)
    }
  }
  const g = new BufferGeometry()
  g.setAttribute('position', new BufferAttribute(new Float32Array(pos), 3))
  g.setIndex(idx)
  g.computeVertexNormals()
  g.computeBoundingSphere()
  return g
}

/** The chips on screen: one instanced mesh of small curled strips, refreshed once a frame. */
export class CargoChips {
  readonly group = new Group()
  readonly pool = new ChipPool()
  private readonly geometry = curlGeometry()
  private readonly material = new MeshStandardMaterial({ color: 0xf2f4f7, metalness: 0.85, roughness: 0.28, flatShading: true })
  private readonly mesh: InstancedMesh
  private readonly colorAttr: InstancedBufferAttribute
  private last = 0

  constructor() {
    this.group.name = 'cargoChips'
    this.mesh = new InstancedMesh(this.geometry, this.material, CHIP_MAX)
    this.mesh.instanceMatrix.setUsage(DynamicDrawUsage)
    this.colorAttr = new InstancedBufferAttribute(new Float32Array(CHIP_MAX * 3).fill(1), 3)
    this.colorAttr.setUsage(DynamicDrawUsage)
    this.mesh.instanceColor = this.colorAttr
    this.mesh.frustumCulled = false
    // millimetre chips: a shadow of theirs is under a texel of the key's map
    this.mesh.castShadow = false
    this.mesh.receiveShadow = false
    this.mesh.count = 0
    this.mesh.visible = false
    dressMetals(this.mesh)
    this.group.add(this.mesh)
  }

  /** `tool`: the body being cut, so each cut throws at its own rate */
  emit(p: Vector3, radius: number, floorY?: number, tool = 0): void {
    this.pool.emit(p.x, p.y, p.z, radius, floorY, tool)
  }

  /** advance by the wall time since the last call (capped, so a stalled tab does not fling a burst) */
  update(now: number): void {
    const dt = this.last > 0 ? Math.min(0.05, Math.max(0, (now - this.last) / 1000)) : 0
    this.last = now
    const had = this.mesh.count
    this.pool.step(dt)
    const n = this.pool.count
    if (n === 0 && had === 0) return
    this.mesh.count = n
    this.mesh.visible = n > 0
    ;(this.mesh.instanceMatrix.array as Float32Array).set(this.pool.matrices.subarray(0, n * 16))
    this.mesh.instanceMatrix.needsUpdate = true
    ;(this.colorAttr.array as Float32Array).set(this.pool.colors.subarray(0, n * 3))
    this.colorAttr.needsUpdate = true
  }

  clear(): void {
    this.pool.clear()
    this.mesh.count = 0
    this.mesh.visible = false
  }

  dispose(): void {
    this.group.remove(this.mesh)
    retireInstancedMesh(this.mesh)
    this.material.dispose()
  }
}
