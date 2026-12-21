import type { FrameDressing } from '../../core/frame'
import { fromTRS, minus, mul, plus, times } from '../../core/geometry/affine'
import type { Vec3 } from '../../core/rig/rigPose'
import type { FilmAnchor } from './cargo'
import { mesh, packedMesh } from './mesh'
import type { Target } from './piece'
import { rustPrimitive } from './sceneMeshKernel'
import { BLEND, FILM, finish, floatWord } from './surface'
import type { Instance, SceneTable } from './table'

const sleeve = packedMesh(rustPrimitive(2))
const web = mesh({ positions: [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0], indices: [0, 1, 2, 0, 2, 3] })
export const filmGeometry = { sleeve, web }
const edgeWidth = .025
const close = (a: Vec3, b: Vec3) => a[0] === b[0] && a[1] === b[1] && a[2] === b[2]

export function filmSurface(d: Pick<FrameDressing, 'color' | 'opacity'>, band: boolean) {
  const opacity = Math.min(1, Math.max(.05, Math.round(d.opacity * 20) / 20))
  const s = finish(d.color, FILM | BLEND, band ? opacity : Math.min(.9, opacity + .2))
  if (band) s.light = floatWord(1)
  return s
}

function bandLocal(d: FrameDressing) {
  const size = minus(d.max, d.min)
  size[1] = Math.max(.0001, size[1])
  return fromTRS(times(plus(d.min, d.max), .5), undefined, size)
}

// Keep growing film on its own instance. Changing a bound local transform
// would resend the bindings and orientations of every load at each step.
class Band {
  readonly dressing = true
  readonly tinted = false
  readonly item: Instance<Target>
  local: number[]
  bound = false

  constructor(table: SceneTable<Target>, readonly body: FilmAnchor, d: FrameDressing) {
    this.local = bandLocal(d)
    this.item = table.add({ ignorePick: true }, sleeve, filmSurface(d, true), undefined, true, this)
    this.bind(table, true)
  }

  bind(table: SceneTable<Target>, enabled: boolean) {
    if (this.body.soft || this.bound === enabled) return
    this.bound = enabled
    const slots = this.body.slots
    if (enabled) slots.push(this)
    else slots.splice(slots.indexOf(this), 1)
    table.bodies.invalidate()
  }

  get model() { return mul(this.body.model, this.local) }
}

interface Wrap {
  band: Band
  sheets: Instance<Target>[]
  pose?: readonly number[]
  d: FrameDressing
  seen: number
}

function snapshot(d: FrameDressing): FrameDressing {
  const w = d.web
  return { ...d, min: [...d.min], max: [...d.max], color: [...d.color], web: w && { ...w, from: [...w.from], to: [...w.to] } }
}

function sameWeb(a: FrameDressing['web'], b: FrameDressing['web']) {
  return a === b || (a && b && a.y0 === b.y0 && a.y1 === b.y1 && a.from[0] === b.from[0] &&
    a.from[1] === b.from[1] && a.to[0] === b.to[0] && a.to[1] === b.to[1])
}

export class Film {
  private wraps = new Map<string, Wrap>()
  private version = 0

  constructor(private table: SceneTable<Target>) {}

  apply(all: readonly FrameDressing[] | undefined, bodies: ReadonlyMap<number, FilmAnchor>) {
    if (!all?.length && !this.wraps.size) return
    const seen = ++this.version
    if (all) for (const d of all) {
      const body = bodies.get(d.anchor)
      if (!body) continue
      const key = d.anchor + '/' + d.id
      let wrap = this.wraps.get(key)
      if (!wrap || wrap.band.body !== body) {
        if (wrap) this.remove(wrap)
        wrap = { band: new Band(this.table, body, d), sheets: [], pose: body.soft ? body.model : undefined, d: snapshot(d), seen }
        this.wraps.set(key, wrap)
        if (d.web) this.sheet(wrap.sheets, d)
        continue
      }
      wrap.seen = seen
      const old = wrap.d
      const changed = old.opacity !== d.opacity || !close(old.color, d.color)
      const resized = !close(old.min, d.min) || !close(old.max, d.max)
      const paid = !sameWeb(d.web, old.web)
      if (resized) {
        wrap.band.local = bandLocal(d)
        wrap.band.bind(this.table, false)
      } else if (!d.web || !paid) {
        wrap.band.bind(this.table, true)
      }
      const pose = wrap.band.bound ? undefined : body.model
      if (resized || wrap.pose !== pose) this.table.touch(wrap.band.item)
      wrap.pose = pose
      if (changed) this.table.paint(wrap.band.item, filmSurface(d, true))
      if (paid || changed) this.sheet(wrap.sheets, d)
      if (resized || changed || paid) wrap.d = snapshot(d)
    }
    for (const [key, wrap] of this.wraps) if (wrap.seen !== seen) {
      this.remove(wrap)
      this.wraps.delete(key)
    }
  }

  private remove({ band, sheets }: Wrap) {
    band.bind(this.table, false)
    this.table.remove(band.item)
    for (const item of sheets) this.table.remove(item)
  }

  private sheet(rows: Instance<Target>[], d: FrameDressing) {
    if (!d.web) {
      while (rows.length) this.table.remove(rows.pop()!)
      return
    }
    const { from, to, y0, y1 } = d.web
    const dx = to[0] - from[0], dz = to[1] - from[1]
    const length = Math.hypot(dx, dz)
    const height = Math.max(.0001, y1 - y0), edge = Math.min(height, edgeWidth)
    const material = filmSurface(d, false)
    // The web is in world space. A second ply along both edges catches the light.
    for (let i = 0; i < 3; i++) {
      const model = [length ? dx : .0001, 0, dz, 0, 0, i ? edge : height, 0, 0,
        length ? -dz / length : 0, 0, length ? dx / length : 1, 0, from[0], i === 2 ? y1 - edge : y0, from[1], 1]
      const slot = rows[i]
      if (slot) {
        this.table.move(slot, model)
        if (slot.color.some((v, j) => v !== material.color[j])) this.table.paint(slot, material)
      } else rows.push(this.table.add({ ignorePick: true }, web, material, model))
    }
  }
}
