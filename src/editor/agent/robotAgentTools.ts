// Agent tools for robots: forward/inverse kinematics with clearance checking, and URDF/xacro import helper.

import { prepareScriptCompiler } from '../../core/parts/oipBackend'
import { robotLoadOf } from '../../core/checkLayout'
import { getPackage } from '../../core/parts/partRegistry'
import type { Vec3 } from '../../core/rig/rigPose'
import { rowClashJudge, rowPassesThrough } from '../../core/robot/robotClearance'
import { robotKinematics } from '../../core/robot/robotIk'
import { placedRobotOf, robotRowColumns, robotStartRow, robotToolAt, RobotPoseError, solveRobotPoseFor, type PlacedRobot } from '../../core/robot/robotPoseSolve'
import type { SdkPart } from '../../core/types'
import { URDF_TOOL_AXES, type UrdfToolAxis } from '../../core/urdfToolAxis'
import { XacroError, xacroArgChoices } from '../../core/xacro'
import { addNewPart } from '../controller/partAuthoring'
import { AgentToolError, assertEditable, findPart, optBool, optNum, str, type AgentTool, type AgentToolContext } from './toolKit'

function asked<T>(f: () => T): T {
  try {
    return f()
  } catch (e) {
    if (e instanceof RobotPoseError) throw new AgentToolError(e.message)
    throw e
  }
}

function placedRobot({ store }: AgentToolContext, id: string): PlacedRobot {
  const part = findPart(store.getState().scene, id)
  const pkg = part.type === 'part' ? getPackage((part as SdkPart).packageId) : undefined
  return asked(() => placedRobotOf(id, pkg, part as SdkPart))
}

function clearance({ store }: AgentToolContext, id: string, row: readonly number[]): { passesThrough?: string[] } {
  const scene = store.getState().scene
  const through = rowPassesThrough(findPart(scene, id), row, scene.parts)
  return through.length > 0 ? { passesThrough: through } : {}
}

const vec = (args: Record<string, unknown>, key: string): Vec3 => {
  const v = args[key]
  if (!Array.isArray(v) || v.length !== 3 || !v.every((x) => typeof x === 'number' && Number.isFinite(x))) throw new AgentToolError(`${key} must be [x, y, z] in metres`)
  return [v[0], v[1], v[2]]
}

export const robotPose: AgentTool = {
  name: 'robot_pose',
  description:
    'Read or solve a robot pose with collision clearance (passesThrough). Pass target [x,y,z] to solve inverse kinematics (down default true, optional yawDeg/from/waypoint); ' +
    'omit target to read forward kinematics for row, waypoint or the idle pose.',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'robot part id' },
      target: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3, description: 'IK: target grip point [x, y, z] in metres' },
      down: { type: 'boolean', description: 'IK: point tool straight down (default true)' },
      from: { type: 'number', description: 'IK: starting waypoint index (default idle pose)' },
      yawDeg: { type: 'number', description: 'IK: tool X-axis heading in degrees CCW from +X' },
      waypoint: { type: 'number', description: 'IK: waypoint index to judge move clearance; FK: waypoint index to read' },
      row: { type: 'array', items: { type: 'number' }, description: 'FK: explicit joint values in waypoint columns' },
    },
    required: ['id'],
    additionalProperties: false,
  },
  run: (ctx, args) => {
    const id = str(args, 'id')
    const r = placedRobot(ctx, id)
    if (args.target !== undefined) {
      if (args.row !== undefined) throw new AgentToolError("give 'target' (IK) or 'row' (FK), not both")
      const yawDeg = optNum(args, 'yawDeg')
      const from = optNum(args, 'from')
      const scene = ctx.store.getState().scene
      const robot = findPart(scene, id)
      const judge = rowClashJudge(robot, scene.parts, optNum(args, 'waypoint') ?? from, robotLoadOf(scene.parts, robot.id))
      const result = asked(() => solveRobotPoseFor(r, { target: vec(args, 'target'), down: optBool(args, 'down'), from, yawDeg, judge }))
      if (!result.reached) return { ...result, note: 'not reachable in any arm configuration: this is the closest pose. Check the point is within reach, or try down: false or another yaw.' }
      if (result.clear === false) return { ...result, note: 'every arm configuration that reaches the point passes through another part (passesThrough): do not teach this row. Move the robot, or the point, and ask again.' }
      return result
    }
    const given = args.row
    if (given !== undefined && (!Array.isArray(given) || !given.every((x) => typeof x === 'number' && Number.isFinite(x)))) throw new AgentToolError('row must be numbers')
    const row = Array.isArray(given) ? (given as number[]) : asked(() => robotStartRow(r, optNum(args, 'waypoint')))
    return { row, columns: robotRowColumns(r), ...asked(() => robotToolAt(r, row)), ...clearance(ctx, id, row) }
  },
}

/** Import a .urdf or .xacro robot description as a new robot part definition. Used by import_asset. */
export async function runImportRobot(ctx: AgentToolContext, args: Record<string, unknown>) {
  assertEditable(ctx.store)
  const readModel = ctx.shell?.readModel
  if (!readModel) throw new AgentToolError('importing a robot needs the desktop app')
  const path = str(args, 'path')
  if (!/\.(urdf|xacro)$/i.test(path)) throw new AgentToolError('give the robot as a .urdf or .xacro file')
  const given = args.args ?? {}
  if (typeof given !== 'object' || Array.isArray(given) || !Object.values(given as object).every((v) => typeof v === 'string')) {
    throw new AgentToolError('args must be an object of strings')
  }
  const xacroArgs = given as Record<string, string>
  const toolAxis = args.toolAxis
  if (toolAxis !== undefined && !URDF_TOOL_AXES.includes(toolAxis as UrdfToolAxis)) throw new AgentToolError(`toolAxis must be one of ${URDF_TOOL_AXES.join(', ')}`)
  const file = await readModel(path)
  if ('error' in file) throw new AgentToolError(file.error)
  const files = new Map<string, Blob>((file.files ?? [{ path: file.name, bytes: file.bytes }]).map((f) => [f.path, new Blob([f.bytes as Uint8Array<ArrayBuffer>])]))
  const { importUrdf } = await import('../urdfImport')
  let result: Awaited<ReturnType<typeof importUrdf>>
  try {
    result = await importUrdf(files, file.root ?? file.name, xacroArgs, undefined, toolAxis as UrdfToolAxis | undefined)
    await prepareScriptCompiler()
  } catch (e) {
    if (e instanceof XacroError) {
      const choose = xacroArgChoices(e, [...files.keys()])
      if (choose) throw new AgentToolError(`the argument ${choose.arg} is '${choose.value}', a model the package does not have: call again with args { "${choose.arg}": one of ${choose.choices.join(', ')} }`)
      throw new AgentToolError(`could not expand ${file.name}: ${e.message}`)
    }
    throw new AgentToolError(`could not import ${file.name}: ${(e as Error).message}`)
  }
  const id = addNewPart(ctx.store, {
    name: result.name,
    geometry: result.geometry,
    assets: result.assets,
    materials: result.materials,
    ...(result.behavior ? { behavior: result.behavior } : {}),
  })
  const pkg = getPackage(id)!
  const kin = pkg.geometry.kind === 'rig' ? robotKinematics(pkg.geometry, pkg.behavior) : null
  return {
    id,
    name: result.name,
    links: result.stats.links,
    joints: result.stats.joints,
    ...(kin ? { robot: { waypointColumns: kin.joints.map((j) => `${j.name} ${j.type === 'prismatic' ? 'mm' : '°'}`), gripPoint: kin.end, tools: 'tool' in pkg.params } } : {}),
    triangles: result.stats.triangles,
    ...(result.missing.length ? { missingMeshes: result.missing } : {}),
    ...(result.unreadable.length ? { unreadableMeshes: result.unreadable } : {}),
    ...(result.notes.length ? { notes: result.notes } : {}),
    ...(Object.keys(result.args).length ? { args: result.args } : {}),
    ...(Object.keys(result.switches).length ? { switches: result.switches } : {}),
  }
}
