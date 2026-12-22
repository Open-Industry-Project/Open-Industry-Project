// PLC control for a joint or a grip area without code: the PLC control modes of the node Inspector's Joint and Grip
// area sections. The panel writes the whole behavior script from a config line kept at its top, so the mode is read
// back from the script itself and nothing is added to the manifest format.
//   Two positions (a sliding or turning joint with limits): a BOOL command tag (TRUE drives to B = max, FALSE back to
//     A = min), two BOOL end-position tags and a stroke time; the joint ramps at a constant speed.
//   Spin (a joint that spins endlessly, a wrapping servo): a BOOL run tag, an optional speed tag in rpm (empty: the
//     placed copy's own speed), and a BOOL at-speed tag; the host runs the servo at that velocity.
//   Position (either kind of joint): a REAL target tag, an optional REAL speed tag, a REAL actual-position tag
//     and a BOOL in-position tag. A joint with limits takes metres, or degrees when it turns, and ramps at a constant
//     speed, a travel time giving the speed when no speed tag is wired. A joint that spins endlessly takes degrees
//     and a speed in rpm as Spin has, and the host moves the servo to each new target the shortest way round.
//   Grip tag (a node with a grip area, RigLink.grip): a BOOL tag that closes the gripper while TRUE, and a BOOL tag
//     that says it holds cargo.
//   Dispense tag (a magazine node, RigLink.magazine): a BOOL tag whose rising edge lets one item out, an INT count
//     and a BOOL empty tag, and the two params a placed copy sets: the capacity and the stored product.
// The script is OIP Script, one component per control. A JavaScript script an older version of the panel wrote is
// still read by its config line, and the next change of a control writes it again as OIP Script with the same params.

import type { RigJoint, RigLink } from '../core/parts/partPackage'
import { EMPTY_OIP_PART } from '../core/parts/oipSource'

/** One joint's Two positions control. `time` is the stroke time A to B, in seconds. */
export interface TwoPositions {
  mode: 'twoPositions'
  time: number
  /** The stem of the joint's param keys, kept once written so a placed copy's tag names stay bound to them. */
  key?: string
}

/** One spinning joint's control: the PLC starts and stops it, and may set its speed. */
export interface Spin {
  mode: 'spin'
  key?: string
}

/** One joint's control: the PLC sends it to a position. `time` is the travel time Min to Max, in seconds, of a joint
 *  with limits: it gives the speed when no speed tag is wired. A joint that spins endlessly has its own speed. */
export interface Position {
  mode: 'position'
  time?: number
  key?: string
}

export type JointPlcMode = TwoPositions | Spin | Position

/** One grip area's control: the PLC closes the gripper and reads whether it holds cargo. */
export interface GripTag {
  mode: 'grip'
  key?: string
}

/** One magazine node's control: the PLC asks for an item and reads the count. `capacity` is the default of the
 *  capacity param a placed copy sets. */
export interface MagazineTag {
  mode: 'magazine'
  capacity: number
  key?: string
}

/** What the panel drives: the joints by joint name, the grip areas by {@link gripConfigKey} of their node, and the
 *  magazines by {@link magazineConfigKey} of theirs. */
export type JointPlcConfig = Record<string, JointPlcMode | GripTag | MagazineTag>

const GRIP_PREFIX = 'grip:'

/** The config key of a node's grip area. Not the node's bare name: a joint is often named after its node. */
export const gripConfigKey = (link: string): string => GRIP_PREFIX + link

/** whether the panel's config drives `link`'s grip area */
export const hasGripTag = (config: JointPlcConfig | null, link: string): boolean => config?.[gripConfigKey(link)]?.mode === 'grip'

/** The node a config key names the grip area of */
const gripLinkOf = (key: string): string => key.slice(GRIP_PREFIX.length)

const MAG_PREFIX = 'mag:'

/** The config key of a magazine node */
export const magazineConfigKey = (link: string): string => MAG_PREFIX + link

/** the panel's config for `link`'s magazine, or null when the panel does not drive it */
export const magazineTagOf = (config: JointPlcConfig | null, link: string): MagazineTag | null => {
  const c = config?.[magazineConfigKey(link)]
  return c?.mode === 'magazine' ? c : null
}

const magLinkOf = (key: string): string => key.slice(MAG_PREFIX.length)

/** the node a config key names, for a label: a joint's key is its own name */
const nodeOf = (key: string, mode: string): string => (mode === 'grip' ? gripLinkOf(key) : mode === 'magazine' ? magLinkOf(key) : key)

export const DEFAULT_MAGAZINE_CAPACITY = 8
export const MAX_MAGAZINE_CAPACITY = 60

/** Whether a node can take Dispense tag: a magazine, which is a posable gripper array. */
export function canMagazineTag(link: RigLink): boolean {
  return !!link.magazine && link.array?.posable === true && !!link.grip
}

const CONFIG_PREFIX = '// oip-panel '
/** The line that keeps the script the panel replaced, as a JSON string: None on every control writes it back. */
const PREVIOUS_PREFIX = '// oip-previous '
/** The last line: a sum of the lines above it. A script whose sum does not match was edited by hand. */
const SUM_PREFIX = '// oip-sum '

/** A short sum of a script's text, the same whatever its line ends and trailing blank lines (FNV-1a, 32 bits). */
function sumOf(text: string): string {
  const t = text.replace(/\r\n/g, '\n').replace(/\s+$/, '')
  let h = 0x811c9dc5
  for (let i = 0; i < t.length; i++) h = Math.imul(h ^ t.charCodeAt(i), 0x01000193)
  return (h >>> 0).toString(16).padStart(8, '0')
}

/** The script the panel replaced when it first wrote this one, or null. */
export function readPreviousScript(behavior: string): string | null {
  const line = behavior.split('\n').find((l) => l.startsWith(PREVIOUS_PREFIX))
  if (!line) return null
  try {
    const raw = JSON.parse(line.slice(PREVIOUS_PREFIX.length).trim()) as unknown
    return typeof raw === 'string' && raw.trim() ? raw : null
  } catch {
    return null
  }
}

/**
 * True when a script the panel wrote has been edited by hand since: its sum line does not match its text. The panel
 * then leaves it alone, as it does a script it did not write. A script from before the sum line counts as not edited.
 */
export function isHandEditedPanelScript(behavior: string): boolean {
  if (!readJointPlcConfig(behavior)) return false
  const text = behavior.replace(/\r\n/g, '\n').replace(/\s+$/, '')
  const at = text.lastIndexOf('\n' + SUM_PREFIX)
  if (at < 0) return false
  return text.slice(at + 1 + SUM_PREFIX.length).trim() !== sumOf(text.slice(0, at))
}

const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

export const DEFAULT_STROKE_TIME = 1

/** A blank JavaScript template with comments and whitespace removed. */
const EMPTY_SCRIPT = 'definePart({params:{},step(ctx){},})'

/** The panel's config from a behavior script, or null when the script is not one the panel wrote. */
export function readJointPlcConfig(behavior: string): JointPlcConfig | null {
  const line = behavior.split('\n').find((l) => l.startsWith(CONFIG_PREFIX))
  if (!line) return null
  try {
    const raw = JSON.parse(line.slice(CONFIG_PREFIX.length)) as unknown
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    const out: JointPlcConfig = {}
    for (const [name, v] of Object.entries(raw as Record<string, unknown>)) {
      const c = v as { mode?: unknown; time?: unknown; key?: unknown; capacity?: unknown } | null
      // the key becomes source text, so only a plain identifier is kept
      const key = typeof c?.key === 'string' && KEY_RE.test(c.key) ? { key: c.key } : {}
      if (c?.mode === 'twoPositions' && typeof c.time === 'number' && c.time > 0) out[name] = { mode: 'twoPositions', time: c.time, ...key }
      else if (c?.mode === 'spin') out[name] = { mode: 'spin', ...key }
      else if (c?.mode === 'position') out[name] = { mode: 'position', ...(typeof c.time === 'number' && c.time > 0 ? { time: c.time } : {}), ...key }
      else if (c?.mode === 'grip' && name.startsWith(GRIP_PREFIX)) out[name] = { mode: 'grip', ...key }
      else if (c?.mode === 'magazine' && name.startsWith(MAG_PREFIX) && typeof c.capacity === 'number' && c.capacity >= 1) out[name] = { mode: 'magazine', capacity: c.capacity, ...key }
    }
    return out
  } catch {
    return null
  }
}

/** True when the script has nothing of its own: the new-part template, or a script the panel wrote that has not
 *  been edited by hand since. */
export function isReplaceableBehavior(behavior: string): boolean {
  if (behavior.replace(/\r\n/g, '\n').trimEnd() === EMPTY_OIP_PART.trimEnd()) return true
  if (readJointPlcConfig(behavior)) return !isHandEditedPanelScript(behavior)
  const code = behavior.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '').replace(/\s+/g, '')
  return code === EMPTY_SCRIPT
}

/** Whether a joint can take Two positions: a spinning (servo) joint is moved by its servo, not by a position drive. A
 *  joint with param-driven limits is left out, since the script writes min and max as numbers and a placed copy's
 *  params can narrow them. */
export function canTwoPositions(joint: RigJoint): boolean {
  return !joint.servo && !joint.cosmetic && !joint.mimic && !joint.minParam && !joint.maxParam && joint.min < joint.max
}

/** Whether a joint can take Spin or Position: one that spins endlessly (a revolute wrapping servo, the panel's
 *  Spins endlessly). */
export function canSpin(joint: RigJoint): boolean {
  return joint.type === 'revolute' && joint.servo?.modulo !== undefined && !joint.cosmetic && !joint.mimic
}

/** Whether `mode` can drive `joint`. */
function fits(mode: JointPlcMode, joint: RigJoint): boolean {
  if (mode.mode === 'position') return canSpin(joint) || canTwoPositions(joint)
  return mode.mode === 'twoPositions' ? canTwoPositions(joint) : canSpin(joint)
}

/** Whether a node can take Grip tag: one with a grip area that is not repeated (a copy of an array grips by index). */
export function canGripTag(link: RigLink): boolean {
  return !!link.grip && !link.array
}

/** The param keys of one joint: identifiers made from its name, unique within the script. */
function keyBase(name: string, taken: Set<string>): string {
  const words = name.split(/[^A-Za-z0-9]+/).filter(Boolean)
  let base = words.map((w, i) => (i === 0 ? w.charAt(0).toLowerCase() + w.slice(1) : w.charAt(0).toUpperCase() + w.slice(1))).join('')
  if (!base || /^[0-9]/.test(base)) base = `j${base}`
  let key = base
  for (let n = 2; taken.has(key); n++) key = `${base}${n}`
  taken.add(key)
  return key
}

/** Each configured joint's key stem: the one it was written with, else a new one made from its name in config order.
 *  A script written before stems were kept gets the same stems back, since it was written in that same order. */
function keyStems(config: JointPlcConfig): Record<string, string> {
  const taken = new Set<string>()
  const out: Record<string, string> = {}
  for (const [name, c] of Object.entries(config)) {
    if (c.key && !taken.has(c.key)) {
      taken.add(c.key)
      out[name] = c.key
    }
  }
  for (const name of Object.keys(config)) out[name] ??= keyBase(name, taken)
  return out
}

/** The PLC-facing param keys the script declares for each configured joint or grip area. */
export function jointPlcKeys(
  config: JointPlcConfig,
): Record<
  string,
  { toB: string; atA: string; atB: string; time: string; run: string; speed: string; atSpeed: string; rpm: string; target: string; actual: string; inPosition: string; close: string; holding: string; capacity: string; product: string; productSettings: string; dispense: string; count: string; empty: string }
> {
  const out: ReturnType<typeof jointPlcKeys> = {}
  for (const [name, k] of Object.entries(keyStems(config))) {
    out[name] = { toB: `${k}ToB`, atA: `${k}AtA`, atB: `${k}AtB`, time: `${k}Time`, run: `${k}Run`, speed: `${k}Speed`, atSpeed: `${k}AtSpeed`, rpm: `${k}Rpm`, target: `${k}Target`, actual: `${k}Actual`, inPosition: `${k}InPosition`, close: `${k}Close`, holding: `${k}Holding`, ...magazineKeys(k) }
  }
  return out
}

/** The param keys of a magazine node with key stem `k`: the two its rig link names, and its tags. */
export function magazineKeys(k: string): { capacity: string; product: string; productSettings: string; dispense: string; count: string; empty: string } {
  return { capacity: `${k}Capacity`, product: `${k}Product`, productSettings: `${k}ProductSettings`, dispense: `${k}Dispense`, count: `${k}Count`, empty: `${k}Empty` }
}

const num = (n: number): string => String(Math.round(n * 1e9) / 1e9)
const RPM = (2 * Math.PI) / 60

/**
 * The behavior script for `config` over the rig's joints and links. A configured joint or grip area that no longer
 * exists or can no longer take its mode is dropped. An empty config gives back `previous`, the script the panel
 * replaced, or the new-part template when there was none. A script for a config that is not empty keeps `previous`
 * in a line of its own.
 */
export function jointPlcBehavior(rawPartName: string, config: JointPlcConfig, joints: readonly RigJoint[], links: readonly RigLink[] = [], previous: string | null = null): string {
  // the name goes into a // comment, so a line break in it would end the comment
  const partName = rawPartName.replace(/[\r\n\u2028\u2029]+/g, ' ')
  // stems over the whole config, before any joint is dropped, so the joints that stay keep theirs
  const stems = keyStems(config)
  const live: JointPlcConfig = {}
  for (const [name, c] of Object.entries(config)) {
    if (c.mode === 'grip') {
      const l = links.find((x) => x.name === gripLinkOf(name))
      if (l && canGripTag(l)) live[name] = { ...c, key: stems[name]! }
      continue
    }
    if (c.mode === 'magazine') {
      const l = links.find((x) => x.name === magLinkOf(name))
      if (l && canMagazineTag(l)) live[name] = { ...c, key: stems[name]! }
      continue
    }
    const j = joints.find((x) => x.name === name)
    if (j && fits(c, j)) live[name] = { ...c, key: stems[name]! }
  }
  const names = Object.keys(live)
  if (names.length === 0) return previous ?? EMPTY_OIP_PART
  const keys = jointPlcKeys(live)
  // one joint or grip area: plain labels. Several: each label names its joint, or its grip area's node.
  const label = (name: string, text: string): string => JSON.stringify(names.length > 1 ? `${nodeOf(name, live[name]!.mode)}: ${text}` : text)
  const header = [
    `// ${partName} - written by the Part Editor (PLC control of a joint, a grip area or a magazine). Changing a PLC`,
    `// control, a joint's limits, a grip area or a magazine there writes this script again. Once you edit it here,`,
    `// the Part Editor leaves it alone, and asks before a PLC control replaces it.`,
    `${CONFIG_PREFIX}${JSON.stringify(live)}`,
    // a line break in the kept script is escaped by the JSON, so it stays one line. U+2028 and U+2029 end a line
    // in a script too, and JSON leaves them as they are
    ...(previous ? [`${PREVIOUS_PREFIX}${JSON.stringify(previous).replace(/[\u2028\u2029]/g, (c) => (c === '\u2028' ? '\\u2028' : '\\u2029'))}`] : []),
    ``,
  ]
  const signed = (lines: string[]): string => {
    const text = lines.join('\n')
    return `${text}\n${SUM_PREFIX}${sumOf(text)}\n`
  }
  const field = (head: string, values: string): string => `  ${head} { ${values} };`
  /** a tag of the Comms group */
  const tag = (dir: 'input' | 'output', key: string, type: 'bool' | 'int' | 'real', text: string, desc: string, more = ''): string =>
    field(`${dir} ${key}: ${type} = ""`, `group: "Comms", label: ${text},${more}\n    desc: ${JSON.stringify(desc)}`)
  const rows: string[] = []
  for (const name of names) {
    const k = keys[name]!
    const c = live[name]!
    if (c.mode === 'grip') {
      rows.push(
        tag('input', k.close, 'bool', label(name, 'Grip'), 'TRUE closes the gripper: it takes the cargo in its grip area. FALSE lets it go. Empty: it stays open.'),
        tag('output', k.holding, 'bool', label(name, 'Holding'), 'TRUE while the gripper holds cargo.'),
        `  component gripper { gripper: ${JSON.stringify(gripLinkOf(name))}, tagParam: "${k.close}", holdingTagParam: "${k.holding}" };`,
      )
      continue
    }
    if (c.mode === 'magazine') {
      const link = links.find((x) => x.name === magLinkOf(name))!
      const capacity = Math.max(1, Math.min(MAX_MAGAZINE_CAPACITY, Math.round(c.capacity)))
      rows.push(
        field(`param ${k.product}: string = ${JSON.stringify(link.magazine!.part)}`, `product: true, settings: "${k.productSettings}", group: "Magazine", label: ${label(name, 'Stored product')},\n    desc: "The cargo part the magazine holds, from the parts in the project. Fill places this product in every position."`),
        field(`param ${k.productSettings}: string = ""`, `hidden: true, label: ${label(name, 'Product settings')}`),
        field(`param ${k.capacity}: number = ${num(capacity)}`, `min: 1, max: ${MAX_MAGAZINE_CAPACITY}, step: 1, group: "Magazine", label: ${label(name, 'Capacity')},\n    desc: "How many items a full magazine holds."`),
        tag('input', k.dispense, 'bool', label(name, 'Dispense (rising edge)'), 'Each rising edge lets ONE item out. An edge during a dispense is counted and served after it.'),
        tag('output', k.count, 'int', label(name, 'Count'), 'How many items are in the magazine.'),
        tag('output', k.empty, 'bool', label(name, 'Empty'), 'TRUE while the magazine holds nothing.'),
        `  component magazine { magazine: ${JSON.stringify(magLinkOf(name))}, dispenseTagParam: "${k.dispense}",`,
        `    countTagParam: "${k.count}", emptyTagParam: "${k.empty}" };`,
      )
      continue
    }
    const j = joints.find((x) => x.name === name)!
    // the limits go in as the joint has them: a rounded one could lie outside the joint's travel
    const drive = `  component positionDrive { joint: ${JSON.stringify(name)}, min: ${j.min}, max: ${j.max}, travelTimeParam: "${k.time}",`
    const maxRpm = j.servo ? Math.round((j.servo.maxVelocity / RPM) * 1000) / 1000 : 0
    // the joint's own speed is the most it runs at
    const rpm = field(`param ${k.rpm}: number = ${num(maxRpm)}`, `min: 1, max: ${num(maxRpm)}, step: 10, label: ${label(name, 'Speed (rpm)')},\n    desc: "The speed when no speed tag is wired."`)
    // the copy's Speed field shows the speed in force while the PLC sets it
    const setpoint = ` setpointFor: "${k.rpm}",`
    if (c.mode === 'twoPositions') {
      const unit = j.type === 'revolute' ? 'rad' : 'm'
      rows.push(
        tag('input', k.toB, 'bool', label(name, 'Command (to B)'), `TRUE moves to B (${num(j.max)} ${unit}), FALSE moves back to A (${num(j.min)} ${unit}). Empty: stays at A.`),
        tag('output', k.atA, 'bool', label(name, 'At A'), 'TRUE while the joint is at A.'),
        tag('output', k.atB, 'bool', label(name, 'At B'), 'TRUE while the joint is at B.'),
        field(`param ${k.time}: number = ${num(c.time)}`, `min: 0.05, max: 60, step: 0.1, label: ${label(name, 'Stroke time (s)')},\n    desc: "Time to travel from A to B, and back."`),
        drive,
        `    commandTagParam: "${k.toB}", atMinTagParam: "${k.atA}", atMaxTagParam: "${k.atB}" };`,
      )
    } else if (c.mode === 'position' && !j.servo) {
      // the PLC's values are metres, or degrees for a joint that turns
      const turns = j.type === 'revolute'
      const unit = turns ? 'deg' : 'm'
      const scale = turns ? 180 / Math.PI : 1
      rows.push(
        tag('input', k.target, 'real', label(name, `Target (${unit})`), `The position the PLC asks for, ${num(j.min * scale)} to ${num(j.max * scale)} ${unit}; one outside is held at the limit. Empty: it stays still.`),
        tag('input', k.speed, 'real', label(name, `Speed (${unit}/s)`), `The speed the PLC asks for, in ${unit}/s. Empty: the speed the Travel time below gives.`),
        tag('output', k.actual, 'real', label(name, `Actual (${unit})`), `The position the joint is at, in ${unit}.`),
        tag('output', k.inPosition, 'bool', label(name, 'In position'), 'TRUE while the joint is at the target.'),
        field(`param ${k.time}: number = ${num(c.time ?? DEFAULT_STROKE_TIME)}`, `min: 0.05, max: 60, step: 0.1, label: ${label(name, 'Travel time (s)')},\n    desc: "Time to travel from Min to Max: the speed of a move when no speed tag is wired."`),
        drive,
        `    ${turns ? 'unit: "deg", ' : ''}targetTagParam: "${k.target}", speedTagParam: "${k.speed}",`,
        `    positionTagParam: "${k.actual}", inPositionTagParam: "${k.inPosition}" };`,
      )
    } else if (c.mode === 'position') {
      rows.push(
        tag('input', k.target, 'real', label(name, 'Target (deg)'), 'The angle the PLC asks for, in degrees. The joint turns to it the shortest way round. Empty: it stays still.'),
        tag('input', k.speed, 'real', label(name, 'Speed (rpm)'), `The speed the PLC asks for, in rpm, up to ${num(maxRpm)}. Empty: the Speed below.`, setpoint),
        tag('output', k.actual, 'real', label(name, 'Actual (deg)'), 'The angle the joint is at, in degrees, 0 to 360.'),
        tag('output', k.inPosition, 'bool', label(name, 'In position'), 'TRUE while the joint stands still at the target.'),
        rpm,
        `  component servoDrive { servo: ${JSON.stringify(name)}, speedParam: "${k.rpm}", speedUnit: "rpm", unit: "deg",`,
        `    targetTagParam: "${k.target}", speedTagParam: "${k.speed}",`,
        `    positionTagParam: "${k.actual}", inPositionTagParam: "${k.inPosition}" };`,
      )
    } else {
      rows.push(
        tag('input', k.run, 'bool', label(name, 'Run'), 'TRUE spins the joint, FALSE stops it. Empty: it stays still.'),
        tag('input', k.speed, 'real', label(name, 'Speed (rpm)'), `The speed the PLC asks for, in rpm, up to ${num(maxRpm)}; negative turns the other way. Empty: the Speed below.`, setpoint),
        tag('output', k.atSpeed, 'bool', label(name, 'At speed'), 'TRUE while the joint runs at the speed asked for.'),
        rpm,
        `  component servoDrive { servo: ${JSON.stringify(name)}, speedParam: "${k.rpm}", speedUnit: "rpm",`,
        `    runTagParam: "${k.run}", speedTagParam: "${k.speed}", atSpeedTagParam: "${k.atSpeed}" };`,
      )
    }
  }
  return signed([...header, `oip PanelControl {`, ...rows, `}`])
}

/**
 * The script to write for `config` in place of `current`. The script the panel first replaced travels with it: one
 * the panel did not write is kept in the new script, and comes back when `config` is empty.
 */
export function nextPanelScript(current: string, partName: string, config: JointPlcConfig, joints: readonly RigJoint[], links: readonly RigLink[] = [], keepPrevious = true): string {
  const previous = !keepPrevious || current === EMPTY_OIP_PART ? null : readJointPlcConfig(current) ? readPreviousScript(current) : current
  return jointPlcBehavior(partName, config, joints, links, previous)
}
