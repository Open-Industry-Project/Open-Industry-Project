import { arrayInstanceDeltas, qFromAxisAngle, rigIterationPlan, rigLinkLocalPoseInto } from '../core/rig/rigPose'
import { robotSetup } from '../core/robot/robotController'
import { robotKinematicsOf } from '../core/robot/robotIk'
import { robotPlanTemplate } from '../core/robot/robotModule'
import { robotPatternOf, robotPatternSlots } from '../core/robot/robotPattern'
import type { ParamValue } from '../core/parts/partApi'
import type { BeamEmitter } from './cargoSensing'
import { buildServos } from './partServos'
import { declarations } from './embeddedBehavior'
import { bindRigTargets } from './kinematicTargets'
import type { RigInstance } from './worldTypes'

// Preserve packed link flags and NaN sentinels across the JSON boundary.
function words(data: Float64Array): number[] {
  return Array.from(new Uint32Array(data.buffer, data.byteOffset, data.length * 2))
}

function robotConfig(rig: RigInstance, params: Record<string, unknown>) {
  const decl = declarations(rig.rec.handle).robot
  if (!decl) throw Error(`Missing robot declaration for ${rig.rec.partId}`)
  const { spec, toolGrip, handGrip, bind } = robotSetup(decl, rig.geo.joints)
  let data: Float64Array
  let table: { data: number[]; n: number; poses: number; blends: number; jobs: number } | undefined
  bind({
    input(size) { return data = new Float64Array(size) },
    load(n, poses, blends, jobs) { table = { data: words(data), n, poses, blends, jobs } },
  }, params)
  if (!table) throw Error(`Missing robot job table for ${rig.rec.partId}`)
  const kin = robotKinematicsOf(rig.geo, decl, params)
  const grid = robotPatternOf(params)
  return {
    table, joints: spec.map(({ name, toNative }) => ({ name, toNative })),
    solver: kin && { data: words(robotPlanTemplate(kin, params)), links: kin.geometry.links.length,
      pattern: grid && [robotPatternSlots(grid), grid.countX, grid.countZ, grid.pitchX, grid.pitchZ, grid.layer, grid.turn] },
    toolJoint: toolGrip?.name, handJoint: handGrip?.name,
    tool: decl.gripper, hand: decl.hand?.gripper, lamp: decl.lamp,
  }
}

/** Compile static rig bindings once. The native world owns the commands, poses and feedback. */
export function nativeWorldRig(rig: RigInstance, params: Record<string, unknown>, kind: string, emitters?: BeamEmitter[]) {
  const { geo, scale, inclineRad, rec } = rig
  const { packet, count, copies, beams } = bindRigTargets(rig, emitters)
  const index = geo.links.findIndex(l => l.name === 'pos' && l.array?.posable)
  const link = geo.links[index]
  const route = (kind === 'agv' || kind === 'gantry') && (!Array.isArray(params.waypoints) || !params.waypoints.length)
    ? rig.pkg.params.waypoints?.default : undefined
  const axes = kind === 'gantry' ? buildServos(geo.joints, params as Record<string, ParamValue>, false) : undefined
  const throughDeck = geo.links.filter(l => l.throughDeck).map(l => l.name)
  const conveyLinks = geo.links.filter(l => l.conveys).map(l => l.name)
  return {
    kind, params: route ? { ...params, waypoints: route } : params,
    pos: kind === 'agv' ? rec.pos : rig.pos, fwd: rec.fwd,
    rotation: rig.rootQuat ?? qFromAxisAngle([0, 1, 0], rig.rotationY), scale, inclineRad,
    links: geo.links.map(l => l.name), joints: geo.joints.map(j => j.name),
    ...(throughDeck.length ? { throughDeck } : {}),
    ...(conveyLinks.length ? { conveyLinks } : {}),
    plan: words(rigIterationPlan(geo, geo.joints, rig.params, [])),
    packet: Array.from(packet), count, copies: copies.map(copy => ({ ...copy })), rays: beams.map(beam => beam.name),
    magazine: link?.array && {
      count: arrayInstanceDeltas(link.array, rig.params, undefined, link.showParam).length,
      rest: Array.from(rigLinkLocalPoseInto(new Float64Array(7), geo, index, {}, undefined, rig.params, inclineRad)),
    },
    robot: kind === 'robot' ? robotConfig(rig, params) : undefined,
    axes: axes && Object.fromEntries(Array.from(axes, ([name, axis]) => [name, { ...axis.cfg, position: axis.x }])),
  }
}
