import type { PartInstance, SceneJSON } from '../core/types/parts'
import type { MainToWorker } from './protocol'

type Edit = Extract<MainToWorker, { type: 'update' | 'updatePatch' }>

function sameExceptPose(a: PartInstance, b: PartInstance) {
  if (a.type !== 'part' || b.type !== 'part') return false
  const copy = { ...a, position: b.position, rotationX: b.rotationX, rotationY: b.rotationY, rotationZ: b.rotationZ }
  return JSON.stringify(copy) === JSON.stringify(b)
}

/** The simulation owns each live product's pose. A scene edit accompanying
 * moveBody or adopt only changes the authored rows needed for later replay. */
export class NativeCargoEdits {
  private readonly parts: PartInstance[]
  private readonly adopted = new Set<string>()
  private cargo = new Set<string>()

  constructor(scene: SceneJSON) {
    this.parts = scene.parts.slice()
  }

  layout(ids: (string | null)[]) {
    this.cargo = new Set(ids.filter((id): id is string => !!id))
  }

  adopt(id: string) {
    this.adopted.add(id)
  }

  accept(edit: Edit) {
    if (edit.type === 'updatePatch') {
      if (edit.packages || !edit.changes.length) return false
      for (const [i, part] of edit.changes) {
        const prev = this.parts[i]
        if (!prev || !this.cargo.has(part.id) || !sameExceptPose(prev, part)) return false
      }
      for (const [i, part] of edit.changes) this.parts[i] = part
      return true
    }
    const parts = edit.scene.parts
    if (edit.syncPackages || parts.length <= this.parts.length) return false
    const added = parts.slice(this.parts.length)
    if (added.some(p => p.type !== 'part' || !this.adopted.has(p.id))) return false
    if (this.parts.some((p, i) => JSON.stringify(p) !== JSON.stringify(parts[i]))) return false
    for (const p of added) {
      this.parts.push(p)
      this.adopted.delete(p.id)
      this.cargo.add(p.id)
    }
    return true
  }
}
