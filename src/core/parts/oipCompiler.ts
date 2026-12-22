import { hostCopy } from '../hostCopy'
import { conveyorDrawing } from '../geometry/beltDrawing'
import { prepareDrawing, type DrawProgram } from '../geometry/procedural'
import { compiledDrawings } from './oipBuiltins.generated'
import { compileScript } from './oipBackend'
import type { LogicOp } from './componentLogic'
import type { PartComponent, ParamSchema, PartDefinition } from './partApi'
import type { CompiledPartScript } from './partScript'

interface Blueprint {
  params: ParamSchema
  program: LogicOp
  bindings: { slot: number; key: string; positive: boolean }[]
}

/** Components of OIP Script only. The frozen JavaScript declarations do not have them. */
type OipComponent = PartComponent | { kind: 'servoDrive'; servo: string } | { kind: 'magazine'; magazine: string }
  | { kind: 'zoneSensor' | 'zoneMark' | 'zoneDress' | 'zoneJoin' | 'zoneProduct'; zone: string }
  | { kind: 'textMatch' | 'textSource' | 'vehicle' } | { kind: 'rowPose'; row: string }

interface Physical {
  components: OipComponent[]
}

interface Controller {
  kind: 'agv' | 'gantry' | 'robot' | 'camera' | 'boxFeed' | 'palletFeed' | 'button' | 'wrapper' | 'dispenser' | 'flex' | 'turntable' | 'scanner'
  reactive: boolean
  definition: Pick<PartDefinition, 'interactive' | 'joints' | 'grippers' | 'lamps' | 'servos' | 'robot'>
}

// Only an output of the Rust compiler can supply instructions. A definition
// authored in JavaScript cannot opt into this path by declaring a property.
const programs = new WeakMap<PartDefinition, Partial<Pick<Blueprint, 'bindings' | 'program'>>>()
const compiledMeshes = new WeakMap<PartDefinition, ReturnType<typeof prepareDrawing>>()
const controllers = new WeakMap<PartDefinition, Controller>()
const passive = new WeakSet<PartDefinition>()

export function oipDrawing(def: PartDefinition) { return compiledMeshes.get(def) }
export function oipController(def: PartDefinition) { return controllers.get(def) }
export function passiveOipPart(def: PartDefinition): boolean { return passive.has(def) }

type Compiled = ({ params: ParamSchema } | Blueprint) & Partial<Physical> &
  Pick<CompiledPartScript, 'geometry' | 'targets'> & Pick<PartDefinition, 'unit'> & {
    paramOrder: string[]
    controller?: Controller
    drawing?: string
    draw?: DrawProgram
    drawLines?: number[]
  }

export function compileOipScript(source: string): CompiledPartScript {
  const encoded = compileScript(source)
  const result: Compiled | { error: string; code: string; line: number; column: number } = JSON.parse(encoded)
  if ('error' in result) return { factory: null, ...result }
  // Rust serializes objects in key order. The inspector follows declaration order.
  const params = Object.fromEntries(result.paramOrder.map(name => [name, result.params[name]!]))
  const catalog = result.drawing && compiledDrawings[result.drawing]
  const program = catalog ? (JSON.parse(catalog) as Compiled).draw : result.draw
  const render = program ? prepareDrawing(program, result.drawLines) : conveyorDrawing(result.drawing)
  if (result.drawing && !render) throw Error('Missing drawing ' + result.drawing)
  return {
    error: '',
    compiledLength: encoded.length,
    drawing: result.drawing,
    drawKey: program && JSON.stringify(program),
    // The app supplies a named drawing. A copy of the part can have other links and materials than the drawing names.
    meshes: result.draw?.meshes,
    hasIdlePose: !!result.controller || result.components?.some(c => 'joint' in c || 'servo' in c || c.kind === 'lampBank' || c.kind === 'curtain' || c.kind === 'rowPose'),
    geometry: result.geometry,
    targets: result.targets,
    factory(definePart) {
      const def: PartDefinition = { params: hostCopy(params) }
      if (render) {
        compiledMeshes.set(def, render)
        def.geometry = (_g, p, context) => render(p, context)
      }
      if (result.unit) def.unit = hostCopy(result.unit)
      if (result.components) {
        const components = hostCopy(result.components)
        def.components = components as PartComponent[]
        const joints: string[] = [], servos: string[] = [], lamps: string[] = [], grippers: string[] = [], hands: string[] = []
        for (const c of components) {
          if ('joint' in c) joints.push(c.joint)
          if ('servo' in c) servos.push(c.servo)
          if ('gripper' in c) grippers.push(c.gripper)
          if ('lamp' in c && c.lamp) lamps.push(c.lamp)
          if (c.kind === 'lampBank') {
            lamps.push(...c.lamps)
            if (c.testSeconds) def.interactive = true
          }
          if (c.kind === 'curtain') lamps.push(c.clearLamp, c.stopLamp, c.mutingLamp)
          if (c.kind === 'cylinder') {
            if (c.homeLamp) lamps.push(c.homeLamp)
            if (c.awayLamp) lamps.push(c.awayLamp)
          }
          if ('activeParam' in c && c.activeParam) hands.push(c.activeParam)
        }
        if (joints.length) def.joints = joints
        if (servos.length) def.servos = servos
        if (lamps.length) def.lamps = lamps
        if (grippers.length) def.grippers = grippers
        if (hands.length) def.interactive = true
        if (hands.length === 1) def.useParam = hands[0]
      }
      if ('program' in result) programs.set(def, { program: result.program, bindings: result.bindings })
      else if (result.components) programs.set(def, {})
      if (result.controller) {
        Object.assign(def, hostCopy(result.controller.definition))
        controllers.set(def, result.controller)
      } else if (!result.components && !('program' in result)) {
        // The reference runner expects an entry point. Indexed runs skip passive parts.
        def.react = () => {}
        passive.add(def)
      }
      definePart(def)
    },
  }
}

export function oipDeclaration(def: PartDefinition) { return programs.get(def) }
