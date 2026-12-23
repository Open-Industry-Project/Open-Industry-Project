// An imported robot saved before the import wrote OIP Script has a generated JavaScript behavior. Its declaration and
// parameters are JSON in that text, so it converts to OIP Script without running it. An edited script does not match
// the generated text and stays as it is.

import { hashText } from '../hash'
import type { ParamSchema } from '../parts/partApi'
import type { RobotDeclaration } from '../parts/partPackage'
import { robotDeclOf, type RobotJoint } from './robotController'
import { robotParams } from './robotPart'
import { passiveScript, robotScript } from './robotScript'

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

// The drum, IBC tote and tote a project could once add. Like the bin they have no part to give way to, and their
// scripts only declare settings. Each is known by the hash of its script without the comment above it.
const CONTAINERS: Readonly<Record<string, { name: string; params: ParamSchema }>> = {
  '840:6s8joo0rct': {
    name: 'Drum',
    params: {
      diameter: { type: 'number', default: 0.58, min: 0.2, max: 1.2, step: 0.01, label: 'Diameter (m)', desc: 'Across the shell. 0.58 m is a 200 litre drum.' },
      height: { type: 'number', default: 0.88, min: 0.2, max: 1.5, step: 0.01, label: 'Height (m)', desc: 'End to end. 0.88 m is a 200 litre drum.' },
      mass: { type: 'number', default: 20, min: 1, max: 400, step: 1, label: 'Mass (kg)', desc: 'Physical mass. An empty 200 litre steel drum is about 20 kg, a full one about 200 kg.' },
      color: { type: 'color', default: '#2a5d8f', label: 'Color', desc: 'The paint on the shell, hoops and lid. The chimes and bung caps stay bare steel.' },
    },
  },
  '357:vc49sksdy9': {
    name: 'IBC Tote',
    params: {
      mass: { type: 'number', default: 65, min: 40, max: 1400, step: 5, label: 'Mass (kg)', desc: 'Physical mass. Empty is about 65 kg; full of water, about 1065 kg.' },
      color: { type: 'color', default: '#eef0ea', label: 'Tank color', desc: 'The tank inside the cage. The cage and base stay bare steel.' },
    },
  },
  '1159:jvfym8hss5': {
    name: 'Tote',
    params: {
      size: {
        type: 'enum', default: '600x400x320', label: 'Size',
        desc: 'Outer length x width x height. The 600 x 400 footprint and its halves are the modular sizes used across distribution. A stack of totes rises by the height less the 15 mm foot per level.',
        options: ['600x400x320', '600x400x420', '600x400x220', '600x400x120', '400x300x320', '400x300x220', '400x300x120', '300x200x120']
          .map((value) => ({ value, label: value.replaceAll('x', ' x ') + ' mm' })),
      },
      mass: { type: 'number', default: 2, min: 0.5, max: 50, step: 0.5, label: 'Mass (kg)', desc: 'Physical mass of the tote and whatever it is taken to hold. An empty 600 x 400 tote is about 2 kg.' },
      color: { type: 'color', default: '#2f6db3', label: 'Color', desc: 'The colour of the plastic.' },
    },
  },
}

function convertSavedContainer(source: string): ConvertedRobot | null {
  // the longest of the three is under 2000 characters, so most scripts are never hashed
  if (source.length > 2000 || !source.includes('definePart(')) return null
  const key = hashText(source.replace(/\r\n/g, '\n').replace(/^(?:\/\/[^\n]*\n|\n)*/, '').trim())
  if (!Object.hasOwn(CONTAINERS, key)) return null
  const { name, params } = CONTAINERS[key]!
  return { behavior: passiveScript(name, params), params }
}

/** A saved script this build can write as OIP Script without running it: an imported robot's, or a retired cargo part's. */
export const convertSavedScript = (source: string): ConvertedRobot | null =>
  convertSavedRobot(source) ?? convertSavedBin(source) ?? convertSavedContainer(source)

/** A part's script as this build keeps it. */
export const currentBehavior = (source: string): string => convertSavedScript(source)?.behavior ?? source
