import { Matrix4, Quaternion, Texture, Vector3 } from 'three'
import { describe, expect, it, vi } from 'vitest'
import type { BoxFrame } from '../../core/frame'
import { PoseStream } from '../../core/cargoChanges'
import { SimBoxes } from './boxes'

vi.mock('../gltf', () => ({ loadTextureBitmap: () => new Texture() }))

function frame(count: number): BoxFrame {
  const quats = new Float32Array(count * 4)
  for (let i = 0; i < count; i++) quats[4 * i + 3] = 1
  return {
    count, ids: Uint32Array.from({ length: count }, (_, i) => i + 1),
    positions: new Float32Array(count * 3), quats, colors: new Float32Array(count * 3),
    halfExtents: new Float32Array(count * 3).fill(0.25), kinds: new Uint8Array(count),
    partIds: Array(count).fill(null), simTime: 0,
  }
}

describe('cargo instance matrices', () => {
  it('updates moved slots and merges movement across a skipped frame', () => {
    const stream = new PoseStream()
    const boxes = new SimBoxes()
    const full = new SimBoxes()
    const compare = (f: BoxFrame) => {
      boxes.apply(f)
      full.apply({ ...f })
      expect(boxes.mesh.instanceMatrix.array).toEqual(full.mesh.instanceMatrix.array)
      expect(boxes.mesh.instanceColor!.array).toEqual(full.mesh.instanceColor!.array)
    }
    const a = frame(8)
    stream.publish(a)
    compare(a)
    const b = frame(8)
    b.positions[12] = 2
    b.quats.set([0, 1, 0, 0], 16)
    stream.publish(b, Uint32Array.of(4))
    boxes.mesh.instanceMatrix.clearUpdateRanges()
    compare(b)
    expect(boxes.mesh.instanceMatrix.updateRanges).toEqual([{ start: 64, count: 16 }])
    stream.publish(frame(8), Uint32Array.of(4))
    const c = frame(8)
    stream.publish(c, new Uint32Array())
    boxes.mesh.instanceMatrix.clearUpdateRanges()
    compare(c)
    expect(boxes.mesh.instanceMatrix.updateRanges).toEqual([{ start: 64, count: 16 }])
    const d = frame(8)
    d.ids.reverse()
    d.colors[0] = 1
    stream.publish(d)
    compare(d)
    boxes.clear()
    const e = frame(8)
    e.ids.reverse()
    e.colors[0] = 1
    stream.publish(e, new Uint32Array())
    compare(e)
    expect(boxes.mesh.count).toBe(8)
    boxes.dispose()
    full.dispose()
  })

  it('keeps unchanged rows off the upload queue and merges pending ranges across frames', () => {
    const boxes = new SimBoxes()
    const f = frame(8)
    boxes.apply(f)
    const attr = boxes.mesh.instanceMatrix
    attr.clearUpdateRanges()
    const version = attr.version
    boxes.mesh.computeBoundingSphere()
    const bounds = boxes.mesh.boundingSphere
    boxes.apply({ ...f })
    expect(attr.version).toBe(version)
    expect(boxes.mesh.boundingSphere).toBe(bounds)
    f.positions[18] = 3
    boxes.apply({ ...f })
    expect(attr.updateRanges).toEqual([{ start: 96, count: 16 }])
    expect(boxes.mesh.boundingSphere).toBeNull()
    f.positions[6] = 1
    boxes.apply({ ...f, count: 4 })
    expect(attr.updateRanges).toEqual([{ start: 32, count: 80 }])
    boxes.mesh.computeBoundingSphere()
    boxes.apply({ ...f, count: 8 })
    expect(boxes.mesh.boundingSphere).toBeNull()
    expect(attr.array[96 + 12]).toBe(3)
    boxes.dispose()
  })

  it('matches three for rotation, nonuniform scale, translation and capacity growth', () => {
    const boxes = new SimBoxes()
    const f = frame(boxes.mesh.instanceMatrix.count + 1)
    for (let i = 0; i < f.count; i++) {
      f.positions.set([i, -i, 0.7], 3 * i)
      new Quaternion(0.2, i / f.count, -0.3, 0.7).normalize().toArray(f.quats, 4 * i)
      f.halfExtents.set([0.2, 0.3, 0.4], 3 * i)
    }
    boxes.apply({ ...f, count: 1 })
    boxes.apply(f)
    f.quats.set([0, 1, 0, 0], 4)
    f.halfExtents[6] = 0.6
    f.positions[9] = 3.25
    boxes.apply({ ...f })
    const expected = new Float32Array(16 * f.count)
    for (let i = 0; i < f.count; i++) {
      new Matrix4().compose(
        new Vector3().fromArray(f.positions, i * 3),
        new Quaternion().fromArray(f.quats, i * 4),
        new Vector3().fromArray(f.halfExtents, i * 3).multiplyScalar(2),
      ).toArray(expected, i * 16)
    }
    expect(boxes.mesh.instanceMatrix.array.slice(0, expected.length)).toEqual(expected)
    boxes.dispose()
  })
})
