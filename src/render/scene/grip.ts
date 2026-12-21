import { memoizeAuthoredCargoFrame } from '../../core/frame'
import { column, fromTRS, mul, orientation } from '../../core/geometry/affine'
import { isCargoPackage } from '../../core/parts/partPackage'
import { getPackage } from '../../core/parts/partRegistry'
import type { Vec3 } from '../../core/rig/rigPose'
import type { SdkPart } from '../../core/types'
import type { IRenderView } from '../api'
import { Cargo } from './cargo'
import type { Factory } from './factory'
import { axes, rgba, type Ink } from './ink'
import { Machine } from './machine'
import type { Target } from './piece'
import type { Projection } from './projection'
import { rustGripDrawBox } from './sceneMeshKernel'
import type { SceneTable } from './table'

type Area = Parameters<IRenderView['setGripArea']>[0]

export class Grip {
  area: Area = null
  enabled = true
  private cargo: Cargo
  private held: Machine[] = []
  private key = ''
  private locals = new WeakMap<object, readonly number[]>()
  private copies: Vec3[] = []
  private authored = memoizeAuthoredCargoFrame()
  private first?: number[]
  private cargoPart?: SdkPart

  constructor(private factory: Factory, private table: SceneTable<Target>, private wake: () => void) {
    this.cargo = new Cargo(table, factory.templates, wake)
  }

  clear() {
    this.cargo.clear()
    for (const item of this.held) item.dispose()
    this.held.length = 0
    this.key = ''
    this.cargoPart = undefined
    this.first = undefined
  }

  preview() {
    const a = this.enabled && this.area?.held ? this.area : null
    const held = a?.held
    const link = a && this.factory.machines.get(a.partId)?.world(a.linkName)
    if (!held || !link) {
      if (this.key) this.clear()
      return
    }
    const key = JSON.stringify(held)
    if (key !== this.key) {
      this.clear()
      const pkg = getPackage(held.packageId)
      if (!pkg) return
      this.key = key
      this.copies = [[0, 0, 0], ...held.copies?.map(v => [...v] as Vec3) ?? []]
      const part: SdkPart = { id: 'grip-area-held', type: 'part', packageId: pkg.id, position: [0, 0, 0], rotationY: 0, params: {} }
      if (isCargoPackage(pkg)) this.cargoPart = part
      else {
        const template = this.factory.templates.get(part, pkg)
        for (let i = 0; i < this.copies.length; i++) this.held.push(new Machine(this.table, part, pkg, template, this.wake))
      }
    }
    const scale = 1 / (Math.hypot(...column(link, 0)) || 1)
    const matrix = mul(link, fromTRS([...held.at], [...held.quat], [scale, scale, scale]))
    if (this.cargoPart) {
      if (matrix.some((n, i) => n !== this.first?.[i])) {
        this.first = matrix
        const frame = this.authored(this.copies.map((_, i) => ({ ...this.cargoPart!, id: 'held-' + i })))
        for (let i = 0; i < frame.ids.length; i++) {
          frame.positions.set(column(mul(matrix, fromTRS(this.copies[i])), 3), i * 3)
          frame.quats.set(orientation(matrix), i * 4)
        }
        this.cargo.apply(frame)
      }
      for (const b of this.cargo.bodies.values()) for (const s of b.slots) s.item.owner.overlay = true
    } else this.held.forEach((machine, i) => {
      const pose = mul(matrix, fromTRS(this.copies[i]))
      for (const { slot } of machine.slots) {
        slot.owner.overlay = true
        const local = this.locals.get(slot) ?? slot.model
        this.locals.set(slot, local)
        const next = mul(pose, local)
        if (next.some((v, j) => v !== slot.model[j])) this.table.move(slot, next)
      }
    })
  }

  draw(ink: Ink, p: Projection) {
    const a = this.area
    if (!a || !this.enabled) return
    const frame = this.factory.machines.get(a.partId)?.world(a.linkName)
    if (!frame) return
    const col = rgba(0x2ef4bc, 0.96)
    if (a.box) {
      rustGripDrawBox(p, frame, a.box.offset, a.box.half, 2, col)
    } else if (a.radius) {
      const c = column(frame, 3), r = a.radius * Math.hypot(...column(frame, 0))
      for (const axis of axes) ink.circle(p, c, axis, r, false, 1.7, col)
    }
  }
}
