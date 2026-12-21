import { mul } from '../../core/geometry/affine'
import { rustDragTranslation } from './sceneMeshKernel'
import type { Instance, ScenePort } from './table'
import type { Surface } from './surface'

type Matrix = readonly number[]

/** The editor needs a world matrix for bounds and repacking. Ordinary
 * pointer moves leave the composition to the native render thread. */
export class RigidSlot<T> implements Instance<T> {
  color: Surface['color']
  root?: Matrix
  local?: Matrix
  private composed?: Matrix

  constructor(readonly owner: T, readonly batch: Instance<T>['batch'], public index: number,
    public surface: Surface, public visible: boolean, model: Matrix) {
    this.color = surface.color
    this.composed = model
  }

  get model() {
    return this.composed ??= mul(this.root!, this.local!)
  }
  set model(m: Matrix) {
    this.composed = m
    this.root = this.local = undefined
  }
  place(root: Matrix, local: Matrix) {
    this.root = root
    this.local = local
    this.composed = undefined
  }
}

type Resolved<T> = RigidSlot<T> & { root: Matrix; local: Matrix }
type Row<T> = (slot: Instance<T>) => number

/** A binding covers only the rigid pieces moved together on this edit.
 * Compare the current rows at submission, after all layout changes. */
export class DragPoses<T> {
  private pending = new Set<RigidSlot<T>>()
  private binding?: {
    port: ScenePort
    rows: Uint32Array
    parents: Uint32Array
    locals: Matrix[]
    colors: Float32Array
    roots: Float64Array
  }

  place(slot: RigidSlot<T>, root: Matrix, local: Matrix) {
    slot.place(root, local)
    this.pending.add(slot)
  }
  invalidate() { this.binding = undefined }
  repacked() { this.pending.clear() }

  flush(port: ScenePort, ordinary: Set<Instance<T>>, rowOf: Row<T>) {
    if (!this.pending.size) return
    const slots: Resolved<T>[] = []
    for (const s of this.pending) {
      if (s.root && s.local && s.visible && s.batch.slots[s.index] === s) slots.push(s as Resolved<T>)
    }
    this.pending.clear()
    if (!port.drag_poses || !slots.length) return
    slots.sort((a, b) => rowOf(a) - rowOf(b))
    for (const s of slots) ordinary.delete(s)
    const current = this.binding
    if (current?.port === port && current.rows.length === slots.length) {
      const roots: Matrix[] = []
      let i = 0
      for (; i < slots.length; i++) {
        const s = slots[i]!, index = current.parents[i]!
        if (current.rows[i] !== rowOf(s) || current.locals[i] !== s.local ||
            (roots[index] && roots[index] !== s.root) ||
            s.color.some((v, j) => current.colors[4 * i + j] !== Math.fround(v))) break
        if (!roots[index]) roots.push(s.root)
      }
      if (i === slots.length) {
        const delta = translation(current.roots, roots)
        if (delta) port.drag_poses(40, delta)
        else port.drag_poses(39, matrices(roots))
        return
      }
    }

    const indices = new Map<Matrix, number>()
    const rows = new Uint32Array(slots.length)
    const parents = new Uint32Array(slots.length)
    const colors = new Float32Array(slots.length * 4)
    const locals: Matrix[] = []
    for (let i = 0; i < slots.length; i++) {
      const s = slots[i]!
      if (!indices.has(s.root)) indices.set(s.root, indices.size)
      parents[i] = indices.get(s.root)!
      rows[i] = rowOf(s)
      colors.set(s.color, i * 4)
      locals.push(s.local)
    }
    const roots = matrices([...indices.keys()])
    port.drag_poses(38, rows, parents, matrices(locals), colors, roots)
    this.binding = { port, rows, parents, locals, colors, roots }
  }
}

function matrices(values: Matrix[]) {
  const data = new Float64Array(values.length * 16)
  for (let i = 0; i < values.length; i++) data.set(values[i]!, 16 * i)
  return data
}

// Use one absolute displacement only when it reproduces every root exactly.
// A rotation, independent snap or loss of precision sends new root matrices.
function translation(base: Float64Array, roots: Matrix[]) {
  return rustDragTranslation(base, roots) ?? undefined
}
