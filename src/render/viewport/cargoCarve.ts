import { Box3, BufferAttribute, BufferGeometry, Color, DynamicDrawUsage, Group, Mesh, MeshStandardMaterial, Quaternion, Sphere, Vector2, Vector3 } from 'three'
import { CARGO_KIND_PART } from '../../core/frame'
import type { BoxFrame } from '../../core/frame'
import { CUT_STRIDE, CarveField, OUTLINE_MARGIN_CELLS, carveStockOf, emptyCarveRect } from '../../core/carve'
import type { CarveStock, FrameCut } from '../../core/carve'
import { retireGeometry } from '../gpuRetire'
import { dressMetals } from '../metalEnvironment'
import { CargoChips } from './cargoChips'
import { AO_RADIUS, CarveCorners, CarveShade, padRect } from './carveShade'
import { carveLookOf } from './carveLook'
import type { CarveLook } from './carveLook'
import { MARK_ROUGHNESS, MARK_TILE, machinedMaps } from './machinedTexture'

const tmpPos = new Vector3()
const tmpQuat = new Quaternion()
const ONE = new Vector3(1, 1, 1)
const rect = new Int32Array(4)
const mrect = new Int32Array(4)
const tmpTip = new Vector3()
const tmpFloor = new Vector3()
/** one cell's corners round its top, and their grid coordinates (CarvedMesh.writeCell) */
const ring = new Int32Array(4)
const ringI = new Int32Array(4)
const ringK = new Int32Array(4)

/**
 * The vertex tints, 0..255 per channel of a normalized byte vertex colour, which the material's colour (the stock's
 * look, carveLook.ts) multiplies. A face a tool left is the look's colour itself. Bar stock as it came is a little
 * duller: by the ratio of brushed to freshly cut aluminium (#dde1e5 to #f3f5f7, linear), whatever the metal.
 */
const TINT_CUT = new Float32Array([255, 255, 255])
const TINT_STOCK = (() => {
  const s = new Color(0xdde1e5), c = new Color(0xf3f5f7)
  return new Float32Array([(s.r / c.r) * 255, (s.g / c.g) * 255, (s.b / c.b) * 255])
})()
/** a cut wall against a cut floor: a little darker, so steps read even where the light falls flat */
const WALL = 0.9
/**
 * how far a rim's top-face normal leans toward the drop, and a wall's top normal leans up: a rounded edge highlight.
 * Kept small: the lean sits on single vertices one cell wide, and a strong one shows the triangles round them.
 */
const RIM_TILT = 0.12
const WALL_TILT = 0.3
/** UV scale: one tile over MARK_TILE metres; STRETCH nearly freezes the other axis, so marks become straight lines */
const UV = 1 / MARK_TILE
const STRETCH = 0.01
/** brushed stock: its lines this many times finer than the tool marks */
const BRUSH = 2.5
/** a wall's feed lines against the floor's marks (one tile up the wall per MARK_TILE), running level round it */
const WALL_LINES = 1

/**
 * A wall's texture coordinate across its lines: by height only, so the lines run level round any wall. The other
 * coordinate is 0 on every wall: one that varies along the wall jumps between cells, or flips the normal map's frame
 * where the wall turns against it, and both draw a vertical seam.
 */
function wallU(y: number): number {
  return y * UV * WALL_LINES
}

/** cells a side of one tile: the unit a cut rewrites and uploads, and the patch a flat face is drawn over in one fan */
const TILE = 16
/** the most quads one tile emits: a top and a bottom per cell, and every wall */
const FACE_MAX = 2 * TILE * TILE
const WALL_MAX = 2 * TILE * (TILE + 1)
/**
 * tiles rewritten per frame over every carved body: about four mills' worth of cuts (each reaches 4 to 9 tiles a
 * frame), so a burst spreads over a few frames instead of stalling one
 */
const TILE_BUDGET = 48
/** a block for `n` quads of `pool` (0 faces, 1 walls), with room for the tile to grow a little */
function blockSize(pool: number, n: number): number {
  return n === 0 ? 0 : Math.min(pool === 0 ? FACE_MAX : WALL_MAX, n + (n >> 2) + 8)
}

/** a quad range gap (quads) the upload bridges rather than sending two ranges */
const RANGE_GAP = 64

// one tile's vertices and quads (indices into those vertices) as they are emitted, before they go to the tile's block
// (one tile at a time, every mesh). A quad adds at most four vertices, so a block of n quad slots holds them.
const sPos = new Float32Array(WALL_MAX * 12)
const sNrm = new Float32Array(WALL_MAX * 12)
const sUv = new Float32Array(WALL_MAX * 8)
const sCol = new Uint8Array(WALL_MAX * 16)
const sIdx = new Uint32Array(WALL_MAX * 6)
/**
 * A tile's top vertices by corner (local to the tile) and height: every top quad at that corner and height shares it,
 * since its position, normal, texture coordinate and occlusion depend on nothing else. A corner meets at most four
 * cells, so four heights. A bottom vertex depends on its corner alone.
 */
const CORNERS = (TILE + 1) * (TILE + 1)
const topN = new Uint8Array(CORNERS)
const topH = new Float32Array(CORNERS * 4)
const topV = new Int32Array(CORNERS * 4)
const botV = new Int32Array(CORNERS)
const quadV = new Int32Array(4)
const bv = new Int32Array(4)
const bx = new Float32Array(4)
const bz = new Float32Array(4)

/**
 * The drawn mesh of one carved field, as quads of real faces only. The field is cut into TILE x TILE tiles, and each
 * tile owns a block of quads in one of two pools: faces (tops and bottoms, drawn with the face material) and walls.
 * A tile whose top is one flat surface of one colour (no wall and no shading change in it) draws that top as one fan
 * round its border points, and a tile with no through-hole near it draws its bottom the same way; otherwise every
 * cell has its quad. The fan keeps every border point the cell quads beside it use, so no T-junction opens a crack.
 * A cut marks the tiles it reaches, and {@link flush} rewrites them (a budget at a time) and uploads just their blocks.
 *
 * Quads meet at the cell corners, and each corner sits where CarveCorners moved it onto the cut's outline, so walls
 * follow the tool's real edge, not the cell grid. Walls get smooth normals from the corners' wall normals; tops and
 * floors stay flat except a lean at a rim. Colour is the stock or cut tint times the baked occlusion (CarveShade).
 */
export class CarvedMesh {
  /** a new geometry when the pools outgrow their buffers: the owner then draws it and retires the one it had */
  geometry: BufferGeometry
  private pos: Float32Array
  private nrm: Float32Array
  private uv: Float32Array
  private col: Uint8Array
  /** six indices a quad slot; a slot nobody uses is (0, 0, 0) twice, which draws nothing and shades one vertex */
  private idx: Uint32Array
  private readonly shade: CarveShade
  private readonly corners: CarveCorners
  private readonly tnx: number
  private readonly tnz: number
  /** quads in the face pool; the wall pool follows it to the end of the buffers */
  private faceCap: number
  private quadCap: number
  /** next free quad of each pool (absolute) */
  private faceEnd = 0
  private wallEnd: number
  /** per tile and pool (tile * 2 + pool, 0 faces, 1 walls): its block's first quad, size and quads in use */
  private readonly start: Int32Array
  private readonly cap: Int32Array
  private readonly used: Int32Array
  /** tiles waiting for a rewrite, first in first out */
  private readonly dirty: Uint8Array
  private readonly queue: Int32Array
  private qHead = 0
  private qLen = 0
  /** quad ranges [start, end) to upload */
  private ranges = new Int32Array(64)
  private nRanges = 0
  /** the buffers were reallocated since the geometry was made */
  private grew = false
  /** quads in use over all blocks */
  private live = 0
  /** quads and vertices emitted into the scratch so far for the tile being written, and that tile's first cell */
  private n = 0
  private v = 0
  private ti0 = 0
  private tk0 = 0
  /** a vertex normal being put together */
  private nx = 0
  private ny = 0
  private nz = 0

  constructor(private readonly f: CarveField) {
    this.tnx = Math.ceil(f.nx / TILE)
    this.tnz = Math.ceil(f.nz / TILE)
    const tiles = this.tnx * this.tnz
    this.start = new Int32Array(tiles * 2)
    this.cap = new Int32Array(tiles * 2)
    this.used = new Int32Array(tiles * 2)
    this.dirty = new Uint8Array(tiles)
    this.queue = new Int32Array(tiles)
    // room for every tile drawn as two fans (and a block's spare) and the stock's edges, grown as cuts need more
    this.faceCap = tiles * (5 * TILE + 8) + 1024
    this.quadCap = this.faceCap + tiles * 2 * TILE + 1024
    this.wallEnd = this.faceCap
    this.pos = new Float32Array(this.quadCap * 12)
    this.nrm = new Float32Array(this.quadCap * 12)
    this.uv = new Float32Array(this.quadCap * 8)
    this.col = new Uint8Array(this.quadCap * 16)
    this.idx = new Uint32Array(this.quadCap * 6)
    this.shade = new CarveShade(f)
    this.corners = new CarveCorners(f)
    for (let t = 0; t < tiles; t++) this.writeTile(t)
    // a new geometry uploads everything
    this.grew = false
    this.nRanges = 0
    this.geometry = this.makeGeometry()
  }

  /**
   * cells i0..i1 x k0..k1 changed (height or outline): bake their occlusion and corners again, and mark the tiles
   * that reaches (the rect grown by the occlusion's reach) for {@link flush}
   */
  update(i0: number, k0: number, i1: number, k1: number): void {
    this.shade.update(i0, k0, i1, k1)
    // a corner reads the four cells round it, and a stamp also moves outline distances a margin beyond its rect
    const o = OUTLINE_MARGIN_CELLS
    this.corners.update(i0 - o, k0 - o, i1 + 1 + o, k1 + 1 + o)
    const m = padRect(this.f, i0, k0, i1, k1, AO_RADIUS + 2, mrect)
    // the walls on a cell's +x and +z sides belong to the next cell's tile
    const t0 = Math.floor(m[0]! / TILE), t1 = Math.floor(Math.min(this.f.nx - 1, m[2]! + 1) / TILE)
    const s0 = Math.floor(m[1]! / TILE), s1 = Math.floor(Math.min(this.f.nz - 1, m[3]! + 1) / TILE)
    for (let s = s0; s <= s1; s++) {
      for (let t = t0; t <= t1; t++) {
        const id = s * this.tnx + t
        if (this.dirty[id]) continue
        this.dirty[id] = 1
        this.queue[(this.qHead + this.qLen++) % this.queue.length] = id
      }
    }
  }

  /** tiles waiting for {@link flush} */
  get pending(): number {
    return this.qLen
  }

  /** rewrite up to `budget` waiting tiles, oldest first, and queue their blocks for upload; returns how many */
  flush(budget = Infinity): number {
    let done = 0
    while (this.qLen > 0 && done < budget) {
      const id = this.queue[this.qHead]!
      this.qHead = (this.qHead + 1) % this.queue.length
      this.qLen--
      this.dirty[id] = 0
      this.writeTile(id)
      done++
    }
    // buffers far larger than what they hold still cost every frame (each slot is a vertex the GPU runs): pack them
    if (done > 0 && !this.grew && this.quadCap > 3 * this.live + 16384) this.repack(-1, 0)
    if (this.grew) {
      // new buffers: a new geometry uploads all of them
      this.grew = false
      this.nRanges = 0
      this.geometry = this.makeGeometry()
    } else {
      if (this.nRanges > 0) this.upload()
      this.drawEnds(this.geometry)
    }
    return done
  }

  private makeGeometry(): BufferGeometry {
    const g = new BufferGeometry()
    const attrs = [
      new BufferAttribute(this.pos, 3),
      new BufferAttribute(this.nrm, 3),
      new BufferAttribute(this.uv, 2),
      // four bytes a vertex: WebGPU has no three-byte vertex format
      new BufferAttribute(this.col, 4, true),
    ]
    for (const a of attrs) a.setUsage(DynamicDrawUsage)
    g.setAttribute('position', attrs[0]!)
    g.setAttribute('normal', attrs[1]!)
    g.setAttribute('uv', attrs[2]!)
    g.setAttribute('color', attrs[3]!)
    const index = new BufferAttribute(this.idx, 1)
    index.setUsage(DynamicDrawUsage)
    g.setIndex(index)
    // tops and bottoms draw with the face material, the walls with the wall material
    g.addGroup(0, 0, 0)
    g.addGroup(this.faceCap * 6, 0, 1)
    this.drawEnds(g)
    const box = new Box3(new Vector3(...this.f.stock.min), new Vector3(...this.f.stock.max))
    g.boundingBox = box
    g.boundingSphere = box.getBoundingSphere(new Sphere())
    return g
  }

  /**
   * each pool drawn up to its last block, not its whole buffer: the room past the end is about a quarter of it
   */
  private drawEnds(g: BufferGeometry): void {
    g.groups[0]!.count = this.faceEnd * 6
    g.groups[1]!.count = (this.wallEnd - this.faceCap) * 6
  }

  /** the queued ranges, sorted and joined across small gaps, onto each attribute */
  private upload(): void {
    const r = this.ranges
    const n = this.nRanges
    // insertion sort by start: a frame queues a few dozen
    for (let i = 1; i < n; i++) {
      const a = r[i * 2]!, b = r[i * 2 + 1]!
      let j = i - 1
      while (j >= 0 && r[j * 2]! > a) {
        r[j * 2 + 2] = r[j * 2]!
        r[j * 2 + 3] = r[j * 2 + 1]!
        j--
      }
      r[j * 2 + 2] = a
      r[j * 2 + 3] = b
    }
    const g = this.geometry
    const pa = g.attributes.position as BufferAttribute, na = g.attributes.normal as BufferAttribute
    const ua = g.attributes.uv as BufferAttribute, ca = g.attributes.color as BufferAttribute
    const ia = g.index!
    let a = r[0]!, b = r[1]!
    for (let i = 1; i <= n; i++) {
      if (i < n && r[i * 2]! <= b + RANGE_GAP) {
        b = Math.max(b, r[i * 2 + 1]!)
        continue
      }
      const q = b - a
      pa.addUpdateRange(a * 12, q * 12)
      na.addUpdateRange(a * 12, q * 12)
      ua.addUpdateRange(a * 8, q * 8)
      ca.addUpdateRange(a * 16, q * 16)
      ia.addUpdateRange(a * 6, q * 6)
      if (i < n) {
        a = r[i * 2]!
        b = r[i * 2 + 1]!
      }
    }
    pa.needsUpdate = true
    na.needsUpdate = true
    ua.needsUpdate = true
    ca.needsUpdate = true
    ia.needsUpdate = true
    this.nRanges = 0
  }

  private range(a: number, b: number): void {
    if (b <= a || this.grew) return
    if (this.nRanges * 2 + 2 > this.ranges.length) {
      const next = new Int32Array(this.ranges.length * 2)
      next.set(this.ranges)
      this.ranges = next
    }
    this.ranges[this.nRanges * 2] = a
    this.ranges[this.nRanges * 2 + 1] = b
    this.nRanges++
  }

  /** emit tile `id`'s faces and walls and put each into its block */
  private writeTile(id: number): void {
    const { nx, nz } = this.f
    const ti = id % this.tnx, tk = (id - ti) / this.tnx
    const i0 = ti * TILE, k0 = tk * TILE
    const i1 = Math.min(nx, i0 + TILE) - 1, k1 = Math.min(nz, k0 + TILE) - 1
    this.ti0 = i0
    this.tk0 = k0
    this.n = 0
    this.v = 0
    this.writeTops(i0, k0, i1, k1)
    this.writeBottoms(i0, k0, i1, k1)
    this.place(id * 2, 0)
    this.n = 0
    this.v = 0
    for (let k = k0; k <= k1; k++) {
      for (let i = i0; i <= i1; i++) this.writeWallX(i, k)
      if (i1 === nx - 1) this.writeWallX(nx, k)
    }
    for (let k = k0; k <= k1; k++) for (let i = i0; i <= i1; i++) this.writeWallZ(i, k)
    if (k1 === nz - 1) for (let i = i0; i <= i1; i++) this.writeWallZ(i, nz)
    this.place(id * 2 + 1, 1)
  }

  /** the scratch's quads into block `slot` of `pool`: a new block at the pool's end when they no longer fit */
  private place(slot: number, pool: number): void {
    const n = this.n
    let s = this.start[slot]!
    let old = this.used[slot]!
    if (n > this.cap[slot]!) {
      if (old > 0) {
        this.zero(s, old)
        this.range(s, s + old)
      }
      const want = blockSize(pool, n)
      const limit = pool === 0 ? this.faceCap : this.quadCap
      if ((pool === 0 ? this.faceEnd : this.wallEnd) + want > limit) this.repack(slot, want)
      if (pool === 0) {
        s = this.faceEnd
        this.faceEnd += want
      } else {
        s = this.wallEnd
        this.wallEnd += want
      }
      this.start[slot] = s
      this.cap[slot] = want
      old = 0
    }
    const v = this.v
    this.pos.set(sPos.subarray(0, v * 3), s * 12)
    this.nrm.set(sNrm.subarray(0, v * 3), s * 12)
    this.uv.set(sUv.subarray(0, v * 2), s * 8)
    this.col.set(sCol.subarray(0, v * 4), s * 16)
    const idx = this.idx
    const base = s * 4
    for (let i = 0, o = s * 6; i < n * 6; i++) idx[o + i] = sIdx[i]! + base
    if (old > n) this.zero(s + n, old - n)
    this.live += n - this.used[slot]!
    this.used[slot] = n
    this.range(s, s + Math.max(n, old))
  }

  /** quad slots s..s+n pointed at vertex 0: they draw nothing */
  private zero(s: number, n: number): void {
    this.idx.fill(0, s * 6, (s + n) * 6)
  }

  /**
   * New buffers with every block packed in tile order and sized to what it holds, with room to spare, and block
   * `slot` (about to move, or -1) left out. The pools keep the blocks left behind by tiles that outgrew theirs and the
   * room of tiles that went flat again (a facing pass), and this drops both.
   */
  private repack(slot: number, want: number): void {
    const tiles = this.tnx * this.tnz
    let faces = want, walls = want
    for (let t = 0; t < tiles * 2; t++) {
      if (t === slot) continue
      const c = blockSize(t & 1, this.used[t]!)
      this.cap[t] = c
      if (t & 1) walls += c
      else faces += c
    }
    const faceCap = Math.ceil(faces * 1.3) + 1024
    const quadCap = faceCap + Math.ceil(walls * 1.3) + 1024
    const pos = new Float32Array(quadCap * 12), nrm = new Float32Array(quadCap * 12)
    const uv = new Float32Array(quadCap * 8), col = new Uint8Array(quadCap * 16)
    const idx = new Uint32Array(quadCap * 6)
    let fe = 0, we = faceCap
    for (let t = 0; t < tiles * 2; t++) {
      if (t === slot) {
        this.live -= this.used[t]!
        this.start[t] = 0
        this.cap[t] = 0
        this.used[t] = 0
        continue
      }
      const c = this.cap[t]!
      const s = this.start[t]!, u = this.used[t]!
      const d = t & 1 ? we : fe
      pos.set(this.pos.subarray(s * 12, (s + u) * 12), d * 12)
      nrm.set(this.nrm.subarray(s * 12, (s + u) * 12), d * 12)
      uv.set(this.uv.subarray(s * 8, (s + u) * 8), d * 8)
      col.set(this.col.subarray(s * 16, (s + u) * 16), d * 16)
      // the block's indices point into its own vertices: moved with them
      const shift = (d - s) * 4
      for (let i = s * 6, o = d * 6, e = (s + u) * 6; i < e; i++, o++) idx[o] = this.idx[i]! + shift
      this.start[t] = d
      if (t & 1) we += c
      else fe += c
    }
    this.pos = pos
    this.nrm = nrm
    this.uv = uv
    this.col = col
    this.idx = idx
    this.faceCap = faceCap
    this.quadCap = quadCap
    this.faceEnd = fe
    this.wallEnd = we
    this.grew = true
    this.nRanges = 0
  }

  /** the tops of cells i0..i1 x k0..k1: one fan when they are one flat surface of one colour, else a quad a cell */
  private writeTops(i0: number, k0: number, i1: number, k1: number): void {
    const f = this.f
    const cr = this.corners
    const row = f.nx + 1
    let flat = true
    for (let ck = k0; ck <= k1 + 1 && flat; ck++) for (let ci = i0; ci <= i1 + 1; ci++) if (cr.mid[ck * row + ci]! >= 0) { flat = false; break }
    if (flat) {
      // no corner has a wall: every cell of the tile, and the ring round it, stands at one height
      const ht = f.h[k0 * f.nx + i0]!
      if (ht <= 0) return
      const stock = ht >= f.top - 1e-6
      const t = stock ? TINT_STOCK : TINT_CUT
      const ao = this.shade.at(i0, k0, ht)
      const c0 = Math.round(t[0]! * ao), c1 = Math.round(t[1]! * ao), c2 = Math.round(t[2]! * ao)
      for (let ck = k0; ck <= k1 + 1 && flat; ck++) {
        for (let ci = i0; ci <= i1 + 1; ci++) {
          const k = this.shade.at(ci, ck, ht)
          if (Math.round(t[0]! * k) !== c0 || Math.round(t[1]! * k) !== c1 || Math.round(t[2]! * k) !== c2) { flat = false; break }
        }
      }
      if (flat) return this.fan(i0, k0, i1, k1, f.y0 + ht, 1, stock, t, ao)
    }
    topN.fill(0)
    for (let k = k0; k <= k1; k++) for (let i = i0; i <= i1; i++) this.writeTop(i, k)
  }

  /**
   * a fan over the cell rect i0..i1 x k0..k1 at height y through every grid point of its border, facing `up`
   * (1 a top, -1 a bottom), packed two triangles a quad round one centre vertex
   */
  private fan(i0: number, k0: number, i1: number, k1: number, y: number, up: number, stock: boolean, t: Float32Array, ao: number): void {
    const f = this.f
    const c = this.faceVertex(f.x0 + ((i0 + i1 + 1) / 2) * f.cx, y, f.z0 + ((k0 + k1 + 1) / 2) * f.cz, up, stock, t, ao)
    // The border's grid points counter-clockwise seen from above, as a cell's ring: up -x, along +z, down +x, back
    // -z. A flat top's corners have not moved, and a bottom's sit on the grid away from a hole.
    const b = this.v
    const push = (ci: number, ck: number) => this.faceVertex(f.x0 + ci * f.cx, y, f.z0 + ck * f.cz, up, stock, t, ao)
    for (let ck = k0; ck <= k1; ck++) push(i0, ck)
    for (let ci = i0; ci <= i1; ci++) push(ci, k1 + 1)
    for (let ck = k1 + 1; ck > k0; ck--) push(i1 + 1, ck)
    for (let ci = i1 + 1; ci > i0; ci--) push(ci, k0)
    // m is even (twice the rect's width plus height): two border steps a quad
    const m = this.v - b
    const at = (j: number) => b + (j % m)
    for (let j = 0; j < m; j += 2) {
      if (up > 0) this.quad(c, at(j), at(j + 1), at(j + 2))
      else this.quad(c, at(j + 2), at(j + 1), at(j))
    }
  }

  /** a flat top (up 1) or bottom (up -1) vertex: the brushed mapping on stock, the tool's marks on a cut floor */
  private faceVertex(x: number, y: number, z: number, up: number, stock: boolean, t: Float32Array, ao: number): number {
    const u = stock ? z * UV * BRUSH : x * UV
    const w = stock ? x * UV * STRETCH : z * UV
    return this.vertex(x, y, z, 0, up, 0, u, w, t, ao)
  }

  private writeTop(i: number, k: number): void {
    const f = this.f
    const ht = f.h[k * f.nx + i]!
    if (ht <= 0) return
    const y = f.y0 + ht
    const stock = ht >= f.top - 1e-6
    const t = stock ? TINT_STOCK : TINT_CUT
    const row = f.nx + 1
    // corners counter-clockwise seen from above: (i, k), (i, k + 1), (i + 1, k + 1), (i + 1, k)
    const q00 = k * row + i
    ring[0] = q00; ring[1] = q00 + row; ring[2] = q00 + row + 1; ring[3] = q00 + 1
    ringI[0] = i; ringI[1] = i; ringI[2] = i + 1; ringI[3] = i + 1
    ringK[0] = k; ringK[1] = k + 1; ringK[2] = k + 1; ringK[3] = k
    // moved corners can bend a quad past its 0-2 diagonal: then it starts one corner on, splitting along 1-3
    const s = this.splitStart(1)
    for (let j = 0; j < 4; j++) {
      const v = (j + s) % 4
      quadV[j] = this.topVertex(ring[v]!, ringI[v]!, ringK[v]!, y, ht, stock, t)
    }
    this.quad(quadV[0]!, quadV[1]!, quadV[2]!, quadV[3]!)
  }

  /**
   * The bottoms of cells i0..i1 x k0..k1, at the stock's floor. Only the outline of a through-hole shows there, so a
   * corner sits on its grid point unless a hole meets it; with no hole in the tile or the ring round it, one fan.
   */
  private writeBottoms(i0: number, k0: number, i1: number, k1: number): void {
    const f = this.f
    const { nx, nz, h } = f
    let whole = true
    for (let k = Math.max(0, k0 - 1); k <= Math.min(nz - 1, k1 + 1) && whole; k++) {
      for (let i = Math.max(0, i0 - 1); i <= Math.min(nx - 1, i1 + 1); i++) if (h[k * nx + i]! <= 0) { whole = false; break }
    }
    if (whole) return this.fan(i0, k0, i1, k1, f.y0, -1, true, TINT_STOCK, 1)
    const cr = this.corners
    const row = nx + 1
    botV.fill(-1)
    for (let k = k0; k <= k1; k++) {
      for (let i = i0; i <= i1; i++) {
        if (h[k * nx + i]! <= 0) continue
        // the same corners as a top, the other way round: (i + 1, k), (i + 1, k + 1), (i, k + 1), (i, k)
        for (let j = 0; j < 4; j++) {
          const ci = j < 2 ? i + 1 : i, ck = j === 1 || j === 2 ? k + 1 : k
          const q = ck * row + ci
          if (this.nearHole(ci, ck)) {
            bx[j] = cr.x[q]!
            bz[j] = cr.z[q]!
          } else {
            bx[j] = f.x0 + ci * f.cx
            bz[j] = f.z0 + ck * f.cz
          }
          const lc = (ck - k0) * (TILE + 1) + ci - i0
          let vi = botV[lc]!
          if (vi < 0) botV[lc] = vi = this.faceVertex(bx[j]!, f.y0, bz[j]!, -1, true, TINT_STOCK, 1)
          bv[j] = vi
        }
        const turn = (a: number, b: number, c: number) => -((bz[b]! - bz[a]!) * (bx[c]! - bx[a]!) - (bx[b]! - bx[a]!) * (bz[c]! - bz[a]!))
        const s = turn(0, 1, 2) > 0 && turn(0, 2, 3) > 0 ? 0 : 1
        this.quad(bv[s]!, bv[(1 + s) % 4]!, bv[(2 + s) % 4]!, bv[(3 + s) % 4]!)
      }
    }
  }

  /** whether a cell round corner (ci, ck) is cut through */
  private nearHole(ci: number, ck: number): boolean {
    const { nx, nz, h } = this.f
    for (let kk = ck - 1; kk <= ck; kk++) {
      if (kk < 0 || kk >= nz) continue
      for (let ii = ci - 1; ii <= ci; ii++) if (ii >= 0 && ii < nx && h[kk * nx + ii]! <= 0) return true
    }
    return false
  }

  /** 0, or 1 when splitting the plan quad `ring` along its 0-2 diagonal would fold a triangle against facing `up` */
  private splitStart(up: number): number {
    const cr = this.corners
    const turn = (a: number, b: number, c: number) => {
      const ax = cr.x[ring[a]!]!, az = cr.z[ring[a]!]!
      // the y of (b - a) x (c - a)
      return ((cr.z[ring[b]!]! - az) * (cr.x[ring[c]!]! - ax) - (cr.x[ring[b]!]! - ax) * (cr.z[ring[c]!]! - az)) * up
    }
    return turn(0, 1, 2) > 0 && turn(0, 2, 3) > 0 ? 0 : 1
  }

  /** the top-face vertex at corner `q` (grid corner ci, ck) for a cell at height `ht`: the tile's one, made once */
  private topVertex(q: number, ci: number, ck: number, y: number, ht: number, stock: boolean, t: Float32Array): number {
    const lc = (ck - this.tk0) * (TILE + 1) + ci - this.ti0
    const n = topN[lc]!
    for (let e = 0; e < n; e++) if (topH[lc * 4 + e] === ht) return topV[lc * 4 + e]!
    const cr = this.corners
    const x = cr.x[q]!, z = cr.z[q]!
    const mid = cr.mid[q]!
    if (mid >= 0 && ht > mid) this.lean(cr.wx[q]! * RIM_TILT, 1, cr.wz[q]! * RIM_TILT)
    else this.lean(0, 1, 0)
    const u = stock ? z * UV * BRUSH : x * UV
    const w = stock ? x * UV * STRETCH : z * UV
    const vi = this.vertex(x, y, z, this.nx, this.ny, this.nz, u, w, t, this.shade.at(ci, ck, ht))
    topH[lc * 4 + n] = ht
    topV[lc * 4 + n] = vi
    topN[lc] = n + 1
    return vi
  }

  /** the wall at x = x0 + iw * cx along row k, between cell iw - 1 and cell iw, if the two differ */
  private writeWallX(iw: number, k: number): void {
    const f = this.f
    const ha = iw > 0 ? f.h[k * f.nx + iw - 1]! : 0
    const hb = iw < f.nx ? f.h[k * f.nx + iw]! : 0
    if (ha === hb) return
    const row = f.nx + 1
    const ca = k * row + iw, cb = ca + row // corners at z_k and z_k+1
    const edge = iw === 0 || iw === f.nx
    // facing the lower side: +x when the cell before is higher
    if (ha > hb) this.wall(cb, ca, iw, k + 1, iw, k, hb, ha, 1, 0, edge)
    else this.wall(ca, cb, iw, k, iw, k + 1, ha, hb, -1, 0, edge)
  }

  /** the wall at z = z0 + kw * cz along column i, between cell kw - 1 and cell kw, if the two differ */
  private writeWallZ(i: number, kw: number): void {
    const f = this.f
    const ha = kw > 0 ? f.h[(kw - 1) * f.nx + i]! : 0
    const hb = kw < f.nz ? f.h[kw * f.nx + i]! : 0
    if (ha === hb) return
    const row = f.nx + 1
    const ca = kw * row + i, cb = ca + 1 // corners at x_i and x_i+1
    const edge = kw === 0 || kw === f.nz
    // facing the lower side: +z when the cell before is higher
    if (ha > hb) this.wall(ca, cb, i, kw, i + 1, kw, hb, ha, 0, 1, edge)
    else this.wall(cb, ca, i + 1, kw, i, kw, ha, hb, 0, -1, edge)
  }

  /**
   * a wall quad from corner p to corner r (p is on the left seen from the front), from height lo up to hi, facing
   * axis (ax, az). Its corners: p low, r low, r high, p high, counter-clockwise from the front.
   */
  private wall(p: number, r: number, pi: number, pk: number, ri: number, rk: number, lo: number, hi: number, ax: number, az: number, edge: boolean): void {
    const f = this.f
    const cr = this.corners
    const t = edge ? TINT_STOCK : TINT_CUT
    const dim = edge ? 1 : WALL
    const ylo = f.y0 + lo, yhi = f.y0 + hi
    const b = this.v
    for (let j = 0; j < 4; j++) {
      const c = j === 0 || j === 3 ? p : r
      const top = j >= 2
      const ci = c === p ? pi : ri, ck = c === p ? pk : rk
      // the corner's normal, which every wall quad meeting there shares: a short step of a round wall faces the
      // grid axis, but its corners sit on the circle, and shading it by the axis draws a vertical line. The axis
      // only where the corner has no normal or one turned away from this face.
      let wx = cr.wx[c]!, wz = cr.wz[c]!
      if (edge || (wx === 0 && wz === 0) || wx * ax + wz * az < -0.3) {
        wx = ax
        wz = az
      }
      if (top) this.lean(wx, WALL_TILT, wz)
      else this.lean(wx, 0, wz)
      const x = cr.x[c]!, z = cr.z[c]!
      const y = top ? yhi : ylo
      const ao = edge ? 1 : this.shade.at(ci, ck, top ? hi : lo)
      this.vertex(x, y, z, this.nx, this.ny, this.nz, wallU(y), 0, t, ao * dim)
    }
    this.quad(b, b + 1, b + 2, b + 3)
  }

  /** the normal (x, y, z), normalized, into this.nx/ny/nz */
  private lean(x: number, y: number, z: number): void {
    const inv = 1 / Math.sqrt(x * x + y * y + z * z)
    this.nx = x * inv
    this.ny = y * inv
    this.nz = z * inv
  }

  /** a new scratch vertex; returns its index in the tile */
  private vertex(x: number, y: number, z: number, nx: number, ny: number, nz: number, u: number, w: number, t: Float32Array, k: number): number {
    const v = this.v++
    const o = v * 3
    sPos[o] = x; sPos[o + 1] = y; sPos[o + 2] = z
    sNrm[o] = nx; sNrm[o + 1] = ny; sNrm[o + 2] = nz
    const ou = v * 2
    sUv[ou] = u; sUv[ou + 1] = w
    const oc = v * 4
    sCol[oc] = Math.min(255, Math.round(t[0]! * k))
    sCol[oc + 1] = Math.min(255, Math.round(t[1]! * k))
    sCol[oc + 2] = Math.min(255, Math.round(t[2]! * k))
    sCol[oc + 3] = 255
    return v
  }

  /** a scratch quad over tile vertices a, b, c, d (counter-clockwise from its front), split along a-c */
  private quad(a: number, b: number, c: number, d: number): void {
    const o = this.n++ * 6
    sIdx[o] = a; sIdx[o + 1] = b; sIdx[o + 2] = c
    sIdx[o + 3] = a; sIdx[o + 4] = c; sIdx[o + 5] = d
  }
}

/** the index of `quads` quads, two triangles each: a view of one array shared by every mesh, grown as needed. The
 *  attribute is not shared: retiring a geometry frees its index buffer with it. */
let quadIdx = new Uint32Array(0)
function quadIndex(quads: number): BufferAttribute {
  if (quadIdx.length < quads * 6) {
    const next = new Uint32Array(Math.max(quads, (quadIdx.length / 6) * 1.5) * 6)
    for (let q = 0, o = 0; o < next.length; q++) {
      const b = q * 4
      next[o++] = b; next[o++] = b + 1; next[o++] = b + 2
      next[o++] = b; next[o++] = b + 2; next[o++] = b + 3
    }
    quadIdx = next
  }
  return new BufferAttribute(quadIdx.subarray(0, quads * 6), 1)
}

/**
 * The carved stock's material in look `look`, with its tool marks at depth `marks` (the normal map's scale). The
 * roughness map carries the marks, so a declared roughness scales it to that mean. No clear coat: under the scene's
 * near-uniform sky it changed nothing visible and costs a heavier shader.
 */
export function carveMaterial(look: CarveLook, marks: number): MeshStandardMaterial {
  return new MeshStandardMaterial({
    color: new Color(look.color[0], look.color[1], look.color[2]),
    metalness: look.metalness,
    roughness: look.roughness === null ? 1 : look.roughness / MARK_ROUGHNESS,
    roughnessMap: machinedMaps().roughness,
    normalMap: machinedMaps().normal,
    normalScale: new Vector2(marks, marks),
    vertexColors: true,
  })
}

/** a box over the stock in the look the carved mesh uses, for a body no tool has touched yet */
function stockGeometry(stock: CarveStock): BufferGeometry {
  const [x0, y0, z0] = stock.min
  const [x1, y1, z1] = stock.max
  // each face's corners, counter-clockwise seen from outside, and its normal
  const faces: [number[], number[]][] = [
    [[x0, y1, z0, x0, y1, z1, x1, y1, z1, x1, y1, z0], [0, 1, 0]],
    [[x1, y0, z0, x1, y0, z1, x0, y0, z1, x0, y0, z0], [0, -1, 0]],
    [[x1, y0, z1, x1, y0, z0, x1, y1, z0, x1, y1, z1], [1, 0, 0]],
    [[x0, y1, z1, x0, y1, z0, x0, y0, z0, x0, y0, z1], [-1, 0, 0]],
    [[x0, y0, z1, x1, y0, z1, x1, y1, z1, x0, y1, z1], [0, 0, 1]],
    [[x0, y1, z0, x1, y1, z0, x1, y0, z0, x0, y0, z0], [0, 0, -1]],
  ]
  const pos: number[] = [], nrm: number[] = [], uv: number[] = [], col: number[] = []
  for (const [p, n] of faces) {
    for (let v = 0; v < 4; v++) {
      const x = p[v * 3]!, y = p[v * 3 + 1]!, z = p[v * 3 + 2]!
      pos.push(x, y, z)
      nrm.push(...n)
      // the same mapping as the carved mesh: brushed top and bottom, lines round the sides
      if (n[1] !== 0) uv.push(z * UV * BRUSH, x * UV * STRETCH)
      else uv.push(wallU(y), 0)
      col.push(Math.round(TINT_STOCK[0]!), Math.round(TINT_STOCK[1]!), Math.round(TINT_STOCK[2]!), 255)
    }
  }
  const g = new BufferGeometry()
  g.setAttribute('position', new BufferAttribute(new Float32Array(pos), 3))
  g.setAttribute('normal', new BufferAttribute(new Float32Array(nrm), 3))
  g.setAttribute('uv', new BufferAttribute(new Float32Array(uv), 2))
  g.setAttribute('color', new BufferAttribute(new Uint8Array(col), 4, true))
  g.setIndex(quadIndex(6))
  // the top and bottom with the face material, the four sides with the wall material, as on the carved mesh
  g.addGroup(0, 12, 0)
  g.addGroup(12, 24, 1)
  g.computeBoundingBox()
  g.computeBoundingSphere()
  return g
}

/** One carvable body on screen: fresh stock until a cut reaches it, then its carved field. */
interface Carved {
  stock: CarveStock
  /** its look's face and wall materials (CargoCarve.materialsOf) */
  materials: MeshStandardMaterial[]
  mesh: Mesh
  /** null while the body is fresh stock (drawn by the shared stock box) */
  field: CarveField | null
  carved: CarvedMesh | null
  /** the cut log replayed into the field, and how many of its segments */
  log: number
  applied: number
  seen: boolean
}

/**
 * Carvable cargo (cargo.carve, ctx.cut) as the stock it is cut from: a block of the body's collider box that loses
 * material wherever a tool's tip passed (BoxFrame.cuts, core/carve.ts). Each body is one mesh placed off its frame row,
 * and its own visual is hidden (SimBoxes leaves its batches out of the draw). An uncut body draws a box shared by every
 * body of its stock. The first cut gives it a heightfield of its own, and each later frame stamps only the new
 * segments of its log and rewrites the cells they touched. A log that is gone or has restarted (a stop, a rewind)
 * returns the body to fresh stock.
 */
export class CargoCarve {
  readonly group = new Group()
  /**
   * The materials of each look (carveLook.ts) by its key, built on its first body. The colour is the look's times the
   * vertex tint (stock or cut, times occlusion), the finish the tool-mark maps (bare aluminium's roughness about 0.3,
   * so the sky reflects as a soft sheen). Faces (tops, floors, bottoms) and walls differ only in how deep the marks
   * read: a wall's feed lines are fainter than a floor's face-milling marks.
   */
  private readonly materials = new Map<string, MeshStandardMaterial[]>()
  readonly chips = new CargoChips()
  private readonly bodies = new Map<number, Carved>()
  private readonly stockBoxes = new Map<CarveStock, BufferGeometry>()
  private readonly logOf = new Map<number, Readonly<FrameCut>>()
  /** the bodies with tiles to rewrite this frame (flushCarves), and which goes first */
  private readonly order: Carved[] = []
  private turn = 0

  constructor() {
    this.group.name = 'cargoCarve'
    this.group.add(this.chips.group)
  }

  /** whether a cargo shape draws as stock here, so its own visual is to be hidden */
  static carvable(ref: Parameters<typeof carveStockOf>[0]): boolean {
    return carveStockOf(ref) !== null
  }

  apply(frame: BoxFrame): void {
    this.logOf.clear()
    for (const c of frame.cuts ?? []) this.logOf.set(c.body, c)
    for (const b of this.bodies.values()) b.seen = false
    const refs = frame.shapeRefs
    if (frame.shapes && refs) {
      for (let i = 0; i < frame.count; i++) {
        if (frame.kinds[i] !== CARGO_KIND_PART) continue
        const key = frame.shapes[i]
        const ref = key ? refs[key] : undefined
        const stock = ref ? carveStockOf(ref) : null
        if (!stock) continue
        const id = frame.ids[i]!
        const materials = this.materialsOf(carveLookOf(ref!))
        let b = this.bodies.get(id)
        if (b && b.stock !== stock) {
          this.drop(id, b)
          b = undefined
        }
        if (!b) {
          b = { stock, materials, mesh: this.mint(this.stockBox(stock), materials), field: null, carved: null, log: 0, applied: 0, seen: true }
          this.bodies.set(id, b)
        } else if (b.materials !== materials) {
          // the same stock in another material (its colour param edited): the cuts stay
          b.materials = materials
          b.mesh.material = materials
          dressMetals(b.mesh)
        }
        b.seen = true
        const was = b.applied
        const log = this.logOf.get(id)
        this.cut(b, log)
        const pi = i * 3
        const qi = i * 4
        tmpPos.set(frame.positions[pi]!, frame.positions[pi + 1]!, frame.positions[pi + 2]!)
        tmpQuat.set(frame.quats[qi]!, frame.quats[qi + 1]!, frame.quats[qi + 2]!, frame.quats[qi + 3]!)
        b.mesh.matrix.compose(tmpPos, tmpQuat, ONE)
        b.mesh.matrixWorldNeedsUpdate = true
        // chips fly from the newest segment's tip, and only while new segments arrive
        if (log && b.applied > was) {
          const o = (b.applied - 1) * CUT_STRIDE
          tmpTip.set(log.segs[o + 3]!, log.segs[o + 4]!, log.segs[o + 5]!).applyMatrix4(b.mesh.matrix)
          // chips land on the table the stock stands on: about its bottom, under the tool
          tmpFloor.set(log.segs[o + 3]!, b.stock.min[1], log.segs[o + 5]!).applyMatrix4(b.mesh.matrix)
          this.chips.emit(tmpTip, log.segs[o + 6]!, tmpFloor.y, id)
        }
      }
    }
    for (const [id, b] of this.bodies) if (!b.seen) this.drop(id, b)
    this.flushCarves()
    this.chips.update(performance.now())
  }

  /**
   * Rewrite the tiles the cuts marked, at most TILE_BUDGET over all bodies, starting with a different body each frame
   * so none waits behind the others. A body whose buffers grew draws its new geometry from here on.
   */
  private flushCarves(): void {
    const order = this.order
    order.length = 0
    for (const b of this.bodies.values()) if (b.carved && b.carved.pending > 0) order.push(b)
    const n = order.length
    if (n === 0) return
    let budget = TILE_BUDGET
    const first = this.turn++ % n
    for (let j = 0; j < n && budget > 0; j++) {
      const b = order[(first + j) % n]!
      const carved = b.carved!
      budget -= carved.flush(budget)
      if (carved.geometry !== b.mesh.geometry) {
        const old = b.mesh.geometry
        this.group.remove(b.mesh)
        b.mesh = this.mint(carved.geometry, b.materials, b.mesh)
        retireGeometry(old)
      }
    }
    order.length = 0
  }

  /** bring body `b`'s field up to its log: the new segments only, or from fresh stock when the log restarted */
  private cut(b: Carved, log: Readonly<FrameCut> | undefined): void {
    const n = log ? Math.floor(log.segs.length / CUT_STRIDE) : 0
    if (!log || log.log !== b.log || n < b.applied) {
      // no log, another log, or a shorter one: back to fresh stock, then replay what there is
      if (b.field) this.toStock(b)
      b.log = log?.log ?? 0
      b.applied = 0
    }
    if (!log || n === b.applied) return
    let fresh = false
    if (!b.field) {
      b.field = new CarveField(b.stock)
      fresh = true
    }
    emptyCarveRect(rect)
    const changed = b.field.stampLog(log.segs, b.applied, n, rect)
    b.applied = n
    // a pass that only refined an outline redraws a carved body, never fresh stock
    if (!changed && (!b.carved || rect[2]! < 0)) return
    if (fresh || !b.carved) {
      b.carved = new CarvedMesh(b.field)
      this.group.remove(b.mesh)
      b.mesh = this.mint(b.carved.geometry, b.materials, b.mesh)
    } else b.carved.update(rect[0]!, rect[1]!, rect[2]!, rect[3]!)
  }

  /** a body's field gone: it draws the shared stock box again */
  private toStock(b: Carved): void {
    if (b.carved) {
      this.group.remove(b.mesh)
      retireGeometry(b.carved.geometry)
      b.mesh = this.mint(this.stockBox(b.stock), b.materials, b.mesh)
    }
    b.field = null
    b.carved = null
  }

  private drop(id: number, b: Carved): void {
    this.group.remove(b.mesh)
    if (b.carved) retireGeometry(b.carved.geometry)
    this.bodies.delete(id)
  }

  private stockBox(stock: CarveStock): BufferGeometry {
    let g = this.stockBoxes.get(stock)
    if (!g) this.stockBoxes.set(stock, (g = stockGeometry(stock)))
    return g
  }

  /** the face and wall materials of `look`, shared by every body of it */
  private materialsOf(look: CarveLook): MeshStandardMaterial[] {
    let m = this.materials.get(look.key)
    if (!m) this.materials.set(look.key, (m = [carveMaterial(look, 0.22), carveMaterial(look, 0.1)]))
    return m
  }

  /** a mesh for `geometry` in `materials` under the group, placed where `like` was */
  private mint(geometry: BufferGeometry, materials: MeshStandardMaterial[], like?: Mesh): Mesh {
    const mesh = new Mesh(geometry, materials)
    mesh.matrixAutoUpdate = false
    mesh.castShadow = true
    mesh.receiveShadow = true
    // the sky to reflect: without it a metal renders dark and flat
    dressMetals(mesh)
    if (like) mesh.matrix.copy(like.matrix)
    this.group.add(mesh)
    return mesh
  }

  /** whether any carvable body is on screen */
  hasVisible(): boolean {
    return this.bodies.size > 0
  }

  clear(): void {
    for (const [id, b] of this.bodies) this.drop(id, b)
    this.chips.clear()
  }

  dispose(): void {
    this.clear()
    for (const g of this.stockBoxes.values()) retireGeometry(g)
    this.stockBoxes.clear()
    this.chips.dispose()
    for (const pair of this.materials.values()) for (const m of pair) m.dispose()
    this.materials.clear()
  }
}
