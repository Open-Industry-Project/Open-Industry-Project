import { rigInclineRad } from '../core/conveyor/conveyorBeds'
import type { BoxFrame } from '../core/frame'
import { resolvePartParams } from '../core/geometry/geometryEval'
import { getPackage } from '../core/parts/partRegistry'
import { qFromAxisAngle, type RigParams } from '../core/rig/rigPose'
import type { SceneJSON } from '../core/types'
import type { RigPoseSource } from './rigKinematics'
import { RigPoseReader } from './rigPoseReader'
import { snapshotRigInputs } from './worldTypes'
import type { MotionRequests, MotionSample } from './motionReader'

import type { BeltControls } from './beltControls'
import type { BeltRay } from './beltSensors'

type Selection = { rows: readonly number[] }
type Columns = Pick<MotionSample, 'ids' | 'kinds' | 'halfExtents' | 'colors' | 'positions' | 'quats'>
const NO_MOVES = new Uint32Array(0)

function copyColumns(f: BoxFrame): Columns {
  return {
    ids: f.ids.slice(), kinds: f.kinds.slice(), halfExtents: f.halfExtents.slice(), colors: f.colors.slice(),
    positions: f.positions.slice(), quats: f.quats.slice(),
  }
}

/** Motion readers can sample at different rates. Their cursors never
 * drain updates intended for another reader or the flow tracker. */
export function beltMotion(frame: () => BoxFrame, beams: ReadonlyMap<string, BeltRay>,
  prefix: (ids: Uint32Array | undefined) => number | undefined, scene: SceneJSON,
  movingRig: (id: string) => RigPoseSource | undefined, controls?: BeltControls) {
  const fixed = new Map<string, RigPoseSource>()
  function find(id: string) {
    const known = movingRig(id) ?? controls?.byId.get(id)?.rig ?? fixed.get(id)
    if (known) return known
    const part = scene.parts.find(p => p.id === id)
    if (part?.type !== 'part') return
    const pkg = getPackage(part.packageId)
    if (pkg?.geometry.kind !== 'rig') return
    const params = resolvePartParams(pkg.params, part.params) as RigParams
    const rig = { geo: pkg.geometry, params, pos: part.position, scale: 1, inclineRad: rigInclineRad(pkg.geometry, params),
      rootQuat: qFromAxisAngle([0, 1, 0], part.rotationY), applied: snapshotRigInputs({}, part.position, part.rotationY) }
    fixed.set(id, rig)
    return rig
  }
  let poseRevision = 0, signalRevision = 0, movingSince = 0
  let moving: Selection | undefined

  function advance(changed: boolean, next: Selection | undefined) {
    if (changed) signalRevision++
    if (moving !== next) movingSince = poseRevision
    moving = next
    poseRevision++
  }

  function bind(requests: MotionRequests) {
    const links = requests.links.length ? new RigPoseReader(requests.links, find) : undefined
    const borrow = requests.borrowUntilStep
    const lamps = new Uint8Array(requests.lamps.length)
    const distances = new Float64Array(requests.beams.length)
    const linkPoses = links?.poses ?? new Float64Array(0)
    const lights = requests.lamps.map(({ partId, name }) => {
      const row = beams.get(partId)
      const control = controls?.byId.get(partId)
      if (control) return () => !!control.lamps?.[name]
      const bank = row?.curtain
      if (bank && [bank.op.clearLamp, bank.op.stopLamp, bank.op.mutingLamp].includes(name)) {
        return () => bank.lamps?.[name] === true
      }
      if (row?.eye.lamp !== name) throw Error('Missing lamp on ' + partId)
      return () => row.reading.hit
    })
    const rays = requests.beams.map(({ partId, name }) => {
      const row = beams.get(partId)
      if (!row || !Object.hasOwn(row.beamHits, name)) throw Error('Missing beam on ' + partId)
      return () => row.beamHits[name]!
    })
    let sampled = -1, revision = -1, since = -1
    let ids: Uint32Array | undefined, selected: Uint32Array | undefined
    let retained: Columns | undefined
    function read(): MotionSample {
      const changedLinks = links?.read() ?? NO_MOVES
      const signalsChanged = revision !== signalRevision
      if (signalsChanged) {
        for (let i = 0; i < lights.length; i++) lamps[i] = +lights[i]!()
        for (let i = 0; i < rays.length; i++) {
          const ray = rays[i]!()
          distances[i] = ray.hit ? ray.distance : Infinity
        }
        revision = signalRevision
      }
      const poses = frame()
      const stablePrefix = prefix(ids)
      const relayout = ids !== poses.ids
      if (relayout) since = -1
      // Readers may skip ticks within one active set. Rebuild the index
      // after compaction even if the parked IDs stayed put.
      let moved: Uint32Array | undefined
      if (sampled === poseRevision) moved = NO_MOVES
      else if (moving && sampled >= movingSince && (!relayout || stablePrefix !== undefined)) {
        if (since !== movingSince) {
          selected = moving.rows.length ? Uint32Array.from(moving.rows) : NO_MOVES
          since = movingSince
        }
        moved = selected
      }
      if (!borrow) {
        if (!retained || relayout) retained = copyColumns(poses)
        else if (moved?.length !== 0) {
          retained.positions.set(poses.positions)
          retained.quats.set(poses.quats)
        }
      }
      sampled = poseRevision
      ids = poses.ids
      const { count, simTime } = poses
      const { kinds, halfExtents, colors, positions, quats } = retained ?? poses
      return { count, simTime, ids: retained?.ids ?? ids, kinds, halfExtents, colors, positions, quats,
        moved, stablePrefix, lamps, distances, linkPoses, changedLinks, signalsChanged }
    }
    return { read }
  }

  return { bind, advance, findRig: find }
}
