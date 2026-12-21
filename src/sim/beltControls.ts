import { rigJointsJson, type RigGeometry } from '../core/parts/partPackage'
import { posableArraysJson, qFromAxisAngle, type RigParams } from '../core/rig/rigPose'
import type { SdkPart } from '../core/types'
import type { SignalValue } from '../core/signalImage'
import * as behavior from './embeddedBehavior'
import { compileDevice } from './deviceCompiler'
import type { RigPoseSource } from './rigKinematics'
import { flatRecEq, snapshotRigInputs, subPosesEq } from './worldTypes'

export interface PanelControl {
  part: SdkPart
  geo: RigGeometry
  params: RigParams
  source: string
  output: string
}

interface Control {
  id: string
  handle: number
  tags: behavior.PartTags
  rig: RigPoseSource
  yaw: number
  idle: boolean
  used: boolean
  values?: behavior.BehaviorOutput['values']
  lamps?: behavior.BehaviorOutput['lamps']
}

/** Buttons and indicators sense no cargo. Their housings stay fixed.
 * Keep their live SDK instances through a transfer to general contact. */
export function beltControls(controls: PanelControl[]) {
  const byId = new Map<string, Control>()
  let revision = 0
  function dispose() {
    for (const row of byId.values()) if (row.handle) behavior.destroy(row.handle)
    byId.clear()
  }

  try {
    for (const { part, source, params, geo } of controls) {
      const { id, position: pos, rotationY: yaw } = part
      const handle = behavior.create(source, JSON.stringify(part.params), rigJointsJson(geo), posableArraysJson(geo), geo, 'indexed', compileDevice)
      if (handle <= 0) throw Error(behavior.error())
      const rig: RigPoseSource = { geo, pos, params, inclineRad: 0, scale: 1, rootQuat: qFromAxisAngle([0, 1, 0], yaw),
        applied: snapshotRigInputs({}, pos, yaw) }
      byId.set(id, { id, handle, rig, yaw, tags: behavior.partTags(handle)!, idle: false, used: false })
    }
  } catch (e) {
    dispose()
    throw e
  }

  type Tags = Record<string, SignalValue>
  function advance(simTime: number, dt: number, tags: Tags, driven: Tags, writable: () => Tags) {
    const before = revision
    for (const row of byId.values()) {
      const { rig, used } = row
      if (!used && row.idle && row.tags.driven === driven && row.tags.same(tags)) continue
      const out = behavior.stepDirect(row.handle, { simTime, tags, driven, used, position: rig.pos }, dt)
      if (!out) throw Error(behavior.error())
      row.idle = !!out.idle
      row.used = false
      for (const name in out.tags) writable()[name] = out.tags[name]!
      if (!flatRecEq(row.lamps, out.lamps)) {
        row.lamps = { ...out.lamps }
        revision++
      }
      if (!flatRecEq(row.values, out.values)) {
        row.values = { ...out.values }
        revision++
      }
      if (!subPosesEq(rig.applied!.subPoses, out.subPoses)) {
        rig.applied = snapshotRigInputs(out, rig.pos, row.yaw)
        revision++
      }
    }
    return revision !== before
  }

  return {
    byId, advance, dispose,
    get revision() { return revision },
    use(id: string) { byId.get(id)!.used = true },
    take(id: string) {
      const row = byId.get(id)
      if (!row) return
      const handle = row.handle
      row.handle = 0
      return handle
    },
    pending() { return [...byId.values()].filter(r => r.used).map(r => r.id) },
    snapshot() {
      return [...byId.values()].map(r => [r.id, r.used, r.idle, r.values, r.lamps, r.rig.applied!.subPoses])
    },
  }
}

export type BeltControls = ReturnType<typeof beltControls>
