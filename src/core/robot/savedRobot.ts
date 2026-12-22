// An imported robot saved before the import wrote OIP Script has a generated JavaScript behavior. Its declaration and
// parameters are JSON in that text, so it converts to OIP Script without running it. An edited script does not match
// the generated text and stays as it is.

import type { ParamSchema } from '../parts/partApi'
import type { RobotDeclaration } from '../parts/partPackage'
import { robotDeclOf, type RobotJoint } from './robotController'
import { robotParams } from './robotPart'
import { robotScript } from './robotScript'

export interface ConvertedRobot { behavior: string; params: ParamSchema }

type Spec = Record<string, unknown>

const GENERATED = /^((?:\/\/[^\n]*\n)*)definePart\(\{\n {2}joints: (\[.*\]),\n(?: {2}grippers: (\[.*\]),\n)?(?: {2}lamps: (\[.*\]),\n)? {2}robot: (\{.*\}),\n {2}params: (\{\n[\s\S]*\n {2}\}),\n {2}step\(ctx\) \{\n {4}ctx\.robot\.step\(\)\n {2}\},\n\}\)\s*$/

/** The parameter options the import has written. Another one means the text was edited. */
const OPTIONS = new Set(['type', 'default', 'dir', 'stType', 'label', 'group', 'desc', 'min', 'max', 'step', 'unit', 'hidden', 'columns', 'arity', 'rows', 'rowNames', 'rowsOf', 'program', 'options', 'onlyWhenDriven'])
const TYPES = new Set(['number', 'boolean', 'string', 'enum', 'numberList', 'tag'])

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)

function convert(source: string): ConvertedRobot | null {
  const match = GENERATED.exec(source.replace(/\r\n/g, '\n'))
  if (!match) return null
  let decl: RobotDeclaration | null
  let stored: Record<string, Spec>
  let lists: unknown[]
  try {
    decl = robotDeclOf(JSON.parse(match[5]!))
    stored = JSON.parse(match[6]!) as Record<string, Spec>
    lists = [2, 3, 4].map((i) => (match[i] === undefined ? [] : JSON.parse(match[i])))
  } catch {
    return null
  }
  if (!decl?.joints?.length || (decl.tool !== undefined && decl.gripper === undefined) || (decl.hand && decl.tool === undefined)) return null
  const grippers = [decl.gripper, decl.hand?.gripper].filter((g) => g !== undefined)
  if (!same(lists, [[...decl.joints, ...(decl.gripJoint ? [decl.gripJoint.name] : [])], grippers, decl.lamp ? [decl.lamp] : []])) return null

  // a waypoint column names its unit, which tells a sliding joint from a turning one
  const columns = stored.waypoints?.columns
  if (!Array.isArray(columns) || columns.length !== decl.joints.length) return null
  const joints = decl.joints.map((name, i): RobotJoint => ({ name, type: String(columns[i]).endsWith('mm') ? 'prismatic' : 'revolute', min: -Infinity, max: Infinity }))
  const current = robotParams(joints, { tools: decl.tool !== undefined, hand: decl.hand !== undefined }) as unknown as Record<string, Spec>

  const params: Record<string, Spec> = {}
  const tags = new Set<unknown>()
  for (const [key, spec] of Object.entries(stored)) {
    if (!/^[A-Za-z_]\w*$/.test(key) || typeof spec !== 'object' || spec === null || !TYPES.has(String(spec.type)) || Object.keys(spec).some((k) => !OPTIONS.has(k))) return null
    const now = Object.hasOwn(current, key) ? current[key] : undefined
    if (spec.type === 'tag') {
      if (!now || typeof spec.default !== 'string' || (spec.default !== '' && tags.has(spec.default))) return null
      tags.add(spec.default)
    }
    if (now && ['type', 'dir', 'stType'].some((k) => spec[k] !== now[k])) return null
    if (key === 'jobs') {
      // a step gained a fifth value later. 0 there means what a missing one did
      if (!Array.isArray(spec.default) || !(Number(spec.arity) <= Number(now!.arity))) return null
      params[key] = { ...now, default: spec.default.map((row: number[]) => Array.from({ length: Number(now!.arity) }, (_, i) => row[i] ?? 0)) }
    } else if (now && spec.arity !== now.arity) return null
    else params[key] = spec
  }
  // settings the import has gained since start at the values the controller used without them
  for (const [key, spec] of Object.entries(current)) params[key] ??= spec
  const comment = match[1]!.split('\n').filter((line) => line !== '')
  const name = /^\/\/ (.*?) - a robot\./.exec(comment[0] ?? '')?.[1] ?? 'Robot'
  const schema = params as unknown as ParamSchema
  return { behavior: robotScript(name, comment, decl, schema), params: schema }
}

// a room reads each part again on every change to it
const recent = new Map<string, ConvertedRobot | null>()

/** A saved robot's generated JavaScript as OIP Script, or null for any other source. */
export function convertSavedRobot(source: string): ConvertedRobot | null {
  if (!source.includes('ctx.robot.step()')) return null
  let result = recent.get(source)
  if (result === undefined) {
    if (recent.size >= 32) recent.clear()
    recent.set(source, (result = convert(source)))
  }
  return result
}

// The stacking bin the catalog once had. It has no part to give way to, and its script only declares two settings.
const BIN_PARAMS = {
  mass: { type: 'number', default: 1.8, min: 0.5, max: 40, step: 0.1, label: 'Mass (kg)', desc: 'Physical mass. An empty bin is about 1.8 kg.' },
  color: { type: 'color', default: '#3c6e9f', label: 'Color', desc: 'The plastic.' },
} as const satisfies ParamSchema
const BIN_JS = `definePart({
  params: {
    mass: { type: 'number', default: 1.8, min: 0.5, max: 40, step: 0.1, label: 'Mass (kg)', desc: 'Physical mass. An empty bin is about 1.8 kg.' },
    color: { type: 'color', default: '#3c6e9f', label: 'Color', desc: 'The plastic.' },
  },
  step() {
  },
})`
const BIN_OIPS = `oip StackingBin {
  param mass: number = 1.8 { min: 0.5, max: 40, step: 0.1, label: "Mass (kg)", desc: "Physical mass. An empty bin is about 1.8 kg." };
  param color: color = "#3c6e9f" { label: "Color", desc: "The plastic." };
  passive;
}
`

function convertSavedBin(source: string): ConvertedRobot | null {
  if (!source.includes('small load carrier') && !source.includes('stacking bin')) return null
  return source.replace(/\r\n/g, '\n').replace(/^(?:\/\/[^\n]*\n|\n)*/, '').trim() === BIN_JS ? { behavior: BIN_OIPS, params: BIN_PARAMS } : null
}

/** A saved script this build can write as OIP Script without running it: an imported robot's, or the retired bin's. */
export const convertSavedScript = (source: string): ConvertedRobot | null => convertSavedRobot(source) ?? convertSavedBin(source)

/** A part's script as this build keeps it. */
export const currentBehavior = (source: string): string => convertSavedScript(source)?.behavior ?? source
