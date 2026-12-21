// Measure each pallet slot once in the moving pallet's local coordinates.
import { apply, column, direction, fromTRS, inverse } from '../../src/core/geometry/affine'
import { CELL, LAYER_PATTERN, PALLET_STACK_PATTERN } from '../../src/editor/demo/demoScenes'

type Motion = { ids: ArrayLike<number>; poses: ArrayLike<number> }

function transform(motion: Motion, i: number) {
  const p = motion.poses, at = i * 7
  return fromTRS([p[at]!, p[at + 1]!, p[at + 2]!], [p[at + 3]!, p[at + 4]!, p[at + 5]!, p[at + 6]!])
}

export function loadedPallet(motion: Motion) {
  const { ids, poses } = motion
  for (let i = 0; i < ids.length; i++) {
    if (Math.hypot(poses[i * 7]! - CELL.loadX, poses[i * 7 + 2]! - CELL.palletZ) < 0.1) return ids[i]!
  }
  throw Error('Missing pallet at the loading station')
}

export function placement(motion: Motion, pallet: number) {
  const ids = Array.from(motion.ids)
  const row = ids.indexOf(pallet)
  if (row < 0) throw Error('Missing loaded pallet')
  const palletPose = transform(motion, row)
  const local = inverse(palletPose)
  if (!local) throw Error('Invalid pallet pose')
  const cases = ids.flatMap((id, i) => {
    if (id === pallet) return []
    const pose = transform(motion, i)
    const axis = direction(local, column(pose, 0))
    return [{ id, point: apply(local, column(pose, 3)), turned: Math.abs(axis[2]) > Math.abs(axis[0]) }]
  })
  const slots = []
  for (const { dx, dy, dz, turns } of PALLET_STACK_PATTERN) {
    const offsets = cases.map(({ point: [x, y, z] }) => Math.hypot(x - dx, y - dy, z - dz))
    const nearest = Math.min(...offsets)
    if (nearest >= 0.15) continue
    const { id, turned, point: [x, y, z] } = cases.splice(offsets.indexOf(nearest), 1)[0]!
    slots.push({ id, turned, aligned: turned === (turns % 2 !== 0), offset: nearest,
      horizontal: Math.hypot(x - dx, z - dz), height: Math.abs(y - dy) })
  }
  return {
    palletZ: palletPose[14]!,
    stacked: slots.length,
    aligned: slots.filter(s => s.aligned).length,
    maxOffset: Math.max(0, ...slots.map(s => s.offset)),
    maxHorizontal: Math.max(0, ...slots.map(s => s.horizontal)),
    maxHeight: Math.max(0, ...slots.map(s => s.height)),
    slots,
  }
}

type Layer = { ids: number[]; turned: number; maxOffset: number }

/** Keep the last complete layer on the forming deck before each lift.
 * Product identities distinguish a lifted layer from later passage over the deck. */
export function pickupSampler() {
  const picked = new Set<number>()
  const layers: Layer[] = []
  let ready: Layer | undefined
  function sample({ ids, poses }: Motion) {
    const deck = CELL.surface + 0.2
    const nearby = []
    let lifted = 0
    for (let i = 0; i < ids.length; i++) {
      const x = poses[7 * i]! - CELL.loadX
      if (Math.abs(x) > 0.7) continue
      const z = poses[7 * i + 2]! - CELL.layerZ
      if (Math.abs(z) > 0.6 || picked.has(ids[i]!)) continue
      const y = poses[7 * i + 1]! - deck
      if (y > 0.04 && ready?.ids.includes(ids[i]!)) lifted++
      if (Math.abs(y) <= 0.04) nearby.push({ id: ids[i]!, x, z, row: i })
    }
    if (ready && lifted === LAYER_PATTERN.length) {
      layers.push(ready)
      for (const id of ready.ids) picked.add(id)
      ready = undefined
    }
    if (nearby.length < LAYER_PATTERN.length) return
    const layer: Layer = { ids: [], turned: 0, maxOffset: 0 }
    const flip = layers.length % 2 === 0 ? 1 : -1
    for (const { dx, dz } of LAYER_PATTERN) {
      const offsets = nearby.map(({ x, z }) => Math.hypot(x - dx * flip, z - dz * flip))
      const nearest = Math.min(...offsets)
      if (nearest > 0.15) return
      const { id, row } = nearby.splice(offsets.indexOf(nearest), 1)[0]!
      const axis = column(transform({ ids, poses }, row), 0)
      if (Math.abs(axis[2]) > Math.abs(axis[0])) layer.turned++
      layer.maxOffset = Math.max(layer.maxOffset, nearest)
      layer.ids.push(id)
    }
    ready = layer
  }
  return { sample, layers }
}
