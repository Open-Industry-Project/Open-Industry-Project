/**
 * One row of a swept deck, resolved: a segment of the centreline at one curvature and one pitch.
 *
 * `length` is the row's **plan** arc length in metres, not its length along the ramp: measured up the ramp it
 * would depend on the grade, which depends on the length. The surface is longer than the plan by
 * hypot(1, rise/length), which is how a commanded m/s divides between turning and climbing
 * ({@link sweepRowDrive}).
 *
 * This is the resolved form, which the generators and readers work in. A **declared** row says how far a curve
 * turns in degrees rather than the plan arc that comes to, so nobody writes trigonometry to spell a spiral:
 * {@link readSweepRows} is the only place the two meet.
 */
export interface SweepRow {
  /** plan arc length of the centreline over this row (m, > 0) */
  length: number
  /** centreline radius (m). 0 is straight, as is anything past a kilometre. Positive turns from +X toward -Z */
  radius: number
  /** height gained over the row (m; negative descends) */
  rise: number
}

/**
 * A swept conveying deck: a centreline built from rows, each a constant-curvature, constant-pitch segment, with a
 * cross-section of one width carried along it. A straight run, a curve, an incline and a spiral are all rows, so the
 * host owns the trigonometry and a part declares only the shape (docs/part-authoring-guide.md).
 *
 * Plan heading `h` runs from local +X toward -Z, the direction the arc bed sweeps: travel is (cos h, -sin h) and a
 * positive radius turns that way, so one curved row with `radius = r` drives at `omega = speed / r` as the arc bed's
 * own deck does. Height is separate: a row's `rise` is spread over its length, which makes the surface a screw rather
 * than a tilt, and the only kind of deck that can pass over itself in plan.
 */

/** a sample of the centreline: plan position, height, and the tangent there */
export interface SweepPose {
  x: number
  z: number
  y: number
  /** plan heading (rad), 0 along local +X, increasing toward -Z */
  heading: number
  /** signed centreline radius of the row the sample is on, 0 on a straight row */
  radius: number
  /** the row's rise per metre of centreline, so a reader can lean the surface normal back by atan(grade) */
  grade: number
}

/** one row with everything the generators need, accumulated once by {@link sweepFrames} */
export interface SweepRowFrame {
  row: SweepRow
  /** arc length along the whole sweep where this row starts */
  s0: number
  start: SweepPose
  end: SweepPose
  /** plan centre of the turn; both NaN on a straight row */
  cx: number
  cz: number
  /** the turn over the row (rad, signed; 0 on a straight row) */
  turn: number
  /** height per radian of turn (m/rad), the climb a curved facet carries; 0 on a straight row */
  risePerRad: number
  /** height per metre of centreline */
  grade: number
}

/** a place on the deck over one plan point. A sweep that passes over itself answers with one of these per turn. */
export interface SweepCandidate {
  /** index into the frames */
  row: number
  /** arc length along the whole sweep */
  s: number
  /** the centreline pose there */
  pose: SweepPose
  /** signed offset from the centreline, toward the inside of a turn; within ±width/2 to be on the deck */
  lateral: number
}

const DEG = Math.PI / 180

/** a straight row declares radius 0; a radius past this is treated as straight, since its turn is unmeasurable */
const STRAIGHT_R = 1000

function isStraight(radius: number): boolean {
  return !Number.isFinite(radius) || Math.abs(radius) < 1e-9 || Math.abs(radius) >= STRAIGHT_R
}

/** the most rows a swept deck may declare */
export const SWEEP_MAX_ROWS = 64
/** the most turning a swept deck may declare, in whole turns. A deck is cut into a facet per 10 degrees of turn,
 *  so this is what keeps a mistyped row from asking for a hundred thousand of them. */
export const SWEEP_MAX_TURNS = 32

/**
 * Read a declared rows table as resolved rows. A declared row is `[extent, radius, rise, bank]`:
 *
 * - `extent` is **degrees of turn** on a curved row and **metres** on a straight one, which the radius decides.
 *   A three-turn spiral is `[1080, 0.8, 3, 0]`, spelled the way the `arc` bed asks for a curve (a sweep in
 *   degrees beside a radius) rather than as the plan arc that works out to.
 * - `radius` is the centreline radius in metres. 0 is straight, and positive turns from +X toward -Z.
 * - `rise` is the height the row gains, negative to descend.
 * - `bank` is reserved and must be 0: a row that declares one is refused rather than quietly flattened, so a
 *   deck that cannot be built does not look built.
 *
 * Null for a table that is absent, malformed, or past the caps.
 */
export function readSweepRows(v: unknown): SweepRow[] | null {
  if (!Array.isArray(v) || v.length === 0 || v.length > SWEEP_MAX_ROWS) return null
  const out: SweepRow[] = []
  let turns = 0
  for (const row of v) {
    if (!Array.isArray(row)) return null
    const [extent, radius, rise, bank] = row as unknown[]
    if (typeof extent !== 'number' || !(extent > 0)) return null
    if (typeof radius !== 'number' || !Number.isFinite(radius)) return null
    if (rise !== undefined && (typeof rise !== 'number' || !Number.isFinite(rise))) return null
    if (bank !== undefined && bank !== 0) return null
    if (isStraight(radius)) {
      out.push({ length: extent, radius, rise: rise ?? 0 })
      continue
    }
    turns += extent / 360
    if (turns > SWEEP_MAX_TURNS) return null
    // the turn the author wrote, as the plan arc it covers: everything downstream works in arc length
    out.push({ length: Math.abs(radius) * extent * DEG, radius, rise: rise ?? 0 })
  }
  return out
}

/**
 * Every row with its start and end pose, its centre of turn and its climb. Pose, candidate and drive readers all
 * take frames, so a sweep is walked once per scene change rather than once per question.
 */
export function sweepFrames(rows: readonly SweepRow[]): SweepRowFrame[] {
  const out: SweepRowFrame[] = []
  let x = 0
  let z = 0
  let y = 0
  let h = 0
  let s0 = 0
  for (const row of rows) {
    const length = Math.max(row.length, 1e-6)
    const straight = isStraight(row.radius)
    const r = straight ? 0 : row.radius
    const grade = row.rise / length
    const turn = straight ? 0 : length / r
    const risePerRad = straight || turn === 0 ? 0 : row.rise / turn
    const start: SweepPose = { x, z, y, heading: h, radius: r, grade }
    // the centre sits one radius along the turn's normal, which is what makes `omega = speed / r` the arc bed's rule
    const cx = straight ? NaN : x - r * Math.sin(h)
    const cz = straight ? NaN : z - r * Math.cos(h)
    if (straight) {
      x += Math.cos(h) * length
      z += -Math.sin(h) * length
    } else {
      h += turn
      x = cx + r * Math.sin(h)
      z = cz + r * Math.cos(h)
    }
    y += row.rise
    const end: SweepPose = { x, z, y, heading: h, radius: r, grade }
    out.push({ row, s0, start, end, cx, cz, turn, risePerRad, grade })
    s0 += length
  }
  return out
}

/** the centreline's whole arc length (m) */
export function sweepLength(frames: readonly SweepRowFrame[]): number {
  const last = frames[frames.length - 1]
  return last ? last.s0 + Math.max(last.row.length, 1e-6) : 0
}

/** the centreline at arc length `s`, clamped to the ends */
export function sweepPoseAt(frames: readonly SweepRowFrame[], s: number): SweepPose | null {
  if (frames.length === 0) return null
  const total = sweepLength(frames)
  const sc = Math.min(Math.max(s, 0), total)
  let i = frames.length - 1
  for (let k = 0; k < frames.length; k++) {
    const f = frames[k]!
    if (sc <= f.s0 + Math.max(f.row.length, 1e-6) + 1e-9) {
      i = k
      break
    }
  }
  const f = frames[i]!
  const t = Math.min(Math.max(sc - f.s0, 0), Math.max(f.row.length, 1e-6))
  const y = f.start.y + f.grade * t
  if (isStraight(f.row.radius)) {
    const h = f.start.heading
    return { x: f.start.x + Math.cos(h) * t, z: f.start.z - Math.sin(h) * t, y, heading: h, radius: 0, grade: f.grade }
  }
  const r = f.row.radius
  const h = f.start.heading + t / r
  return { x: f.cx + r * Math.sin(h), z: f.cz + r * Math.cos(h), y, heading: h, radius: r, grade: f.grade }
}

/** a row's plan footprint, for rejecting it before any inversion: an annulus sector's ring, or a straight row's box */
export function sweepRowBound(
  f: SweepRowFrame,
  width: number,
): { annulus: true; cx: number; cz: number; r0: number; r1: number } | { annulus: false; x0: number; x1: number; z0: number; z1: number } {
  const hw = width / 2
  if (isStraight(f.row.radius)) {
    // the segment's own box, grown by the half width: cheap and never smaller than the deck
    const x0 = Math.min(f.start.x, f.end.x) - hw
    const x1 = Math.max(f.start.x, f.end.x) + hw
    const z0 = Math.min(f.start.z, f.end.z) - hw
    const z1 = Math.max(f.start.z, f.end.z) + hw
    return { annulus: false, x0, x1, z0, z1 }
  }
  const ar = Math.abs(f.row.radius)
  return { annulus: true, cx: f.cx, cz: f.cz, r0: Math.max(ar - hw, 0), r1: ar + hw }
}

/**
 * Every place on the deck over one plan point, nearest-first in `s` order. A row that turns more than once answers
 * once per turn, which is how a spiral reports the turn under a drop rather than whichever came first: the inversion
 * is analytic (`s = r * (h + k*2pi - h0)`), so the turns cost one modulo rather than a search.
 */
export function sweepCandidatesAt(
  frames: readonly SweepRowFrame[],
  width: number,
  lx: number,
  lz: number,
): SweepCandidate[] {
  const hw = width / 2
  const out: SweepCandidate[] = []
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i]!
    const length = Math.max(f.row.length, 1e-6)
    if (isStraight(f.row.radius)) {
      const b = sweepRowBound(f, width)
      if (!b.annulus && (lx < b.x0 || lx > b.x1 || lz < b.z0 || lz > b.z1)) continue
      const h = f.start.heading
      const ux = Math.cos(h)
      const uz = -Math.sin(h)
      const t = (lx - f.start.x) * ux + (lz - f.start.z) * uz
      if (t < -1e-9 || t > length + 1e-9) continue
      // the row's normal, (-sin h, -cos h): a turn's inside, and either side of a straight run
      const lateral = (lx - f.start.x) * -Math.sin(h) + (lz - f.start.z) * -Math.cos(h)
      if (Math.abs(lateral) > hw + 1e-9) continue
      const pose = sweepPoseAt(frames, f.s0 + t)
      if (pose) out.push({ row: i, s: f.s0 + t, pose, lateral })
      continue
    }
    const r = f.row.radius
    const ar = Math.abs(r)
    const d = Math.hypot(lx - f.cx, lz - f.cz)
    if (d < ar - hw - 1e-9 || d > ar + hw + 1e-9) continue
    // Heading space: the centre-to-point direction is r*(sin h, cos h), so a point's heading is atan2(dx, dz)
    // taken through the radius SIGN. On a row that turns the other way the deck lies on the far side of its own
    // centre, and without the sign every reading is half a revolution out: a left-turning deck answered with no
    // surface at any point on its own centreline, so nothing could be dropped on it or sensed over it.
    const sgn = Math.sign(r)
    const hp = Math.atan2(sgn * (lx - f.cx), sgn * (lz - f.cz))
    const lateral = r - Math.sign(r) * d
    const TWO_PI = Math.PI * 2
    // s = r * (hp + k*2pi - h0), so k ranges over the turns the row covers
    const kLo = Math.floor((Math.min(0, f.turn) / r - (hp - f.start.heading)) / TWO_PI) - 1
    const kHi = Math.ceil((Math.max(0, f.turn) / r - (hp - f.start.heading)) / TWO_PI) + 1
    for (let k = kLo; k <= kHi; k++) {
      const t = r * (hp + k * TWO_PI - f.start.heading)
      if (t < -1e-9 || t > length + 1e-9) continue
      const s = f.s0 + Math.min(Math.max(t, 0), length)
      const pose = sweepPoseAt(frames, s)
      if (pose) out.push({ row: i, s, pose, lateral })
    }
  }
  out.sort((a, b) => a.s - b.s)
  return out
}

/** the unit travel direction on the surface at `pose`, climbing with the row it is on */
export function sweepFlow(pose: SweepPose): { x: number; y: number; z: number } {
  const k = 1 / Math.hypot(1, pose.grade)
  return { x: Math.cos(pose.heading) * k, y: pose.grade * k, z: -Math.sin(pose.heading) * k }
}

/**
 * The unit surface normal at `pose`. A swept facet is a hull under an identity pose and has no one tangent, so
 * nothing about it says its slope: read as straight up, a facet of a deck that climbs is up to its grade out, and
 * the seam-edge gate takes the support a carton has from a contact leaning off the surface
 * (geometry/collisionShapes.ts runningSurfaceNormal).
 */
export function sweepNormal(pose: SweepPose): { x: number; y: number; z: number } {
  const k = 1 / Math.hypot(1, pose.grade)
  return { x: -pose.grade * Math.cos(pose.heading) * k, y: k, z: pose.grade * Math.sin(pose.heading) * k }
}

/**
 * Where the sweep is cut into steps, in order: a curved row every `segRad` of turn, a straight row whole. Each
 * station carries the row it ends, so the step between stations i and i+1 belongs to station i+1's row, and
 * neighbours share a station rather than each working out its own copy of the section they meet at.
 */
export function sweepStations(frames: readonly SweepRowFrame[], segRad: number): { s: number; row: number }[] {
  if (frames.length === 0) return []
  const out: { s: number; row: number }[] = [{ s: 0, row: 0 }]
  const step = Math.max(segRad, 1e-3)
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i]!
    const length = Math.max(f.row.length, 1e-6)
    const steps = f.turn === 0 ? 1 : Math.max(1, Math.ceil(Math.abs(f.turn) / step))
    for (let k = 1; k <= steps; k++) out.push({ s: f.s0 + (length * k) / steps, row: i })
  }
  return out
}

/** what a row's facets are driven with at `speed` (m/s along the centreline, negative runs the deck back) */
export interface SweepRowDrive {
  /** a curved row: rotation about (cx, cz), rad/s. 0 on a straight row */
  omega: number
  /** a curved row: the climb the facet carries, m per radian of turn */
  risePerRad: number
  /** a straight row: the world-frame surface velocity, already carrying the row's climb */
  vx: number
  vy: number
  vz: number
}

/**
 * The drive for one row at a commanded belt speed. A part commands m/s (`ctx.setSurfaceSpeed`) and never computes a
 * rotation rate itself, so the geometry has one owner and an author has no formula to get wrong.
 */
export function sweepRowDrive(f: SweepRowFrame, speed: number): SweepRowDrive {
  const straight = isStraight(f.row.radius)
  if (straight) {
    const h = f.start.heading
    // the climb rides in the tangent: a row that rises carries cargo up it, not along the plan projection
    const along = 1 / Math.hypot(1, f.grade)
    return { omega: 0, risePerRad: 0, vx: Math.cos(h) * speed * along, vy: f.grade * speed * along, vz: -Math.sin(h) * speed * along }
  }
  const r = f.row.radius
  // the surface runs at `speed` along the ramp, which is longer than its plan arc by hypot(1, grade)
  const along = 1 / Math.hypot(1, f.grade)
  return { omega: (speed * along) / r, risePerRad: f.risePerRad, vx: 0, vy: 0, vz: 0 }
}
