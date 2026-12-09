// PLC control for a joint or a grip area without code: the PLC control modes of the node Inspector's Joint and Grip
// area sections. The panel writes the whole behavior script from a config line kept at its top, so the mode is read
// back from the script itself and nothing is added to the manifest format.
//   Two positions (a sliding or turning joint with limits): a BOOL command tag (TRUE drives to B = max, FALSE back to
//     A = min), two BOOL end-position tags and a stroke time; the joint ramps at a constant speed.
//   Spin (a joint that spins endlessly, a wrapping servo): a BOOL run tag, an optional speed tag in rpm (empty: the
//     placed copy's own speed), and a BOOL at-speed tag; the host runs the servo at that velocity.
//   Grip tag (a node with a grip area, RigLink.grip): a BOOL tag that closes the gripper while TRUE, and a BOOL tag
//     that says it holds cargo.
//   Dispense tag (a magazine node, RigLink.magazine): a BOOL tag whose rising edge lets one item out, an INT count
//     and a BOOL empty tag, and the two params a placed copy sets: the capacity and the stored product.

import type { RigJoint, RigLink } from '../core/parts/partPackage'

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

export type JointPlcMode = TwoPositions | Spin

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

/** The script with comments and whitespace removed: a new part's template reduces to this. */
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
  if (readJointPlcConfig(behavior)) return !isHandEditedPanelScript(behavior)
  const code = behavior.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '').replace(/\s+/g, '')
  return code === EMPTY_SCRIPT
}

/** Whether a joint can take Two positions: a spinning (servo) joint is posed by the host, not by ctx.setJoint. A
 *  joint with param-driven limits is left out, since the script writes min and max as numbers and a placed copy's
 *  params can narrow them. */
export function canTwoPositions(joint: RigJoint): boolean {
  return !joint.servo && !joint.cosmetic && !joint.mimic && !joint.minParam && !joint.maxParam && joint.min < joint.max
}

/** Whether a joint can take Spin: one that spins endlessly (a revolute wrapping servo, the panel's Spins endlessly). */
export function canSpin(joint: RigJoint): boolean {
  return joint.type === 'revolute' && joint.servo?.modulo !== undefined && !joint.cosmetic && !joint.mimic
}

/** Whether `mode` can drive `joint`. */
function fits(mode: JointPlcMode, joint: RigJoint): boolean {
  return mode.mode === 'spin' ? canSpin(joint) : canTwoPositions(joint)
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
  { toB: string; atA: string; atB: string; time: string; run: string; speed: string; atSpeed: string; rpm: string; close: string; holding: string; capacity: string; product: string; productSettings: string; dispense: string; count: string; empty: string }
> {
  const out: ReturnType<typeof jointPlcKeys> = {}
  for (const [name, k] of Object.entries(keyStems(config))) {
    out[name] = { toB: `${k}ToB`, atA: `${k}AtA`, atB: `${k}AtB`, time: `${k}Time`, run: `${k}Run`, speed: `${k}Speed`, atSpeed: `${k}AtSpeed`, rpm: `${k}Rpm`, close: `${k}Close`, holding: `${k}Holding`, ...magazineKeys(k) }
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
  if (names.length === 0) {
    if (previous) return previous
    return [
      `// ${partName} - a custom part. Its geometry (links/joints) lives in manifest.json; edit it in the`,
      `// app (select a node → Inspector) or here. This script is the behavior, run every simulation tick.`,
      `definePart({`,
      `  params: {},`,
      `  step(ctx) {`,
      `    // Command joints with ctx.setJoint('name', value); read your params via ctx.params.*`,
      `  },`,
      `})`,
      ``,
    ].join('\n')
  }
  const keys = jointPlcKeys(live)
  // one joint or grip area: plain labels. Several: each label names its joint, or its grip area's node.
  const label = (name: string, text: string): string => JSON.stringify(names.length > 1 ? `${nodeOf(name, live[name]!.mode)}: ${text}` : text)
  const params: string[] = []
  const calls: string[] = []
  const posed = names.filter((n) => live[n]!.mode === 'twoPositions')
  const spun = names.filter((n) => live[n]!.mode === 'spin')
  const gripped = names.filter((n) => live[n]!.mode === 'grip').map(gripLinkOf)
  const stocked = names.filter((n) => live[n]!.mode === 'magazine').map(magLinkOf)
  for (const name of names) {
    const k = keys[name]!
    const c = live[name]!
    if (c.mode === 'grip') {
      params.push(
        `    ${k.close}: { type: 'tag', dir: 'in', stType: 'BOOL', default: '', group: 'Comms', label: ${label(name, 'Grip')},`,
        `      desc: 'TRUE closes the gripper: it takes the cargo in its grip area. FALSE lets it go. Empty: it stays open.' },`,
        `    ${k.holding}: { type: 'tag', dir: 'out', stType: 'BOOL', default: '', group: 'Comms', label: ${label(name, 'Holding')},`,
        `      desc: 'TRUE while the gripper holds cargo.' },`,
      )
      calls.push(`    grip(ctx, ${JSON.stringify(gripLinkOf(name))}, p.${k.close}, p.${k.holding})`)
      continue
    }
    if (c.mode === 'magazine') {
      const link = links.find((x) => x.name === magLinkOf(name))!
      const capacity = Math.max(1, Math.min(MAX_MAGAZINE_CAPACITY, Math.round(c.capacity)))
      params.push(
        `    ${k.product}: { type: 'string', product: true, settings: '${k.productSettings}', default: ${JSON.stringify(link.magazine!.part)}, group: 'Magazine', label: ${label(name, 'Stored product')},`,
        `      desc: 'The cargo part the magazine holds, from the parts in the project. Fill places this product in every position.' },`,
        `    ${k.productSettings}: { type: 'string', hidden: true, default: '', label: ${label(name, 'Product settings')} },`,
        `    ${k.capacity}: { type: 'number', default: ${num(capacity)}, min: 1, max: ${MAX_MAGAZINE_CAPACITY}, step: 1, group: 'Magazine', label: ${label(name, 'Capacity')},`,
        `      desc: 'How many items a full magazine holds.' },`,
        `    ${k.dispense}: { type: 'tag', dir: 'in', stType: 'BOOL', default: '', group: 'Comms', label: ${label(name, 'Dispense (rising edge)')},`,
        `      desc: 'Each rising edge lets ONE item out. An edge during a dispense is counted and served after it.' },`,
        `    ${k.count}: { type: 'tag', dir: 'out', stType: 'INT', default: '', group: 'Comms', label: ${label(name, 'Count')},`,
        `      desc: 'How many items are in the magazine.' },`,
        `    ${k.empty}: { type: 'tag', dir: 'out', stType: 'BOOL', default: '', group: 'Comms', label: ${label(name, 'Empty')},`,
        `      desc: 'TRUE while the magazine holds nothing.' },`,
      )
      calls.push(`    magazine(ctx, ${JSON.stringify(magLinkOf(name))}, p.${k.dispense}, p.${k.count}, p.${k.empty})`)
      continue
    }
    const j = joints.find((x) => x.name === name)!
    if (c.mode === 'twoPositions') {
      const unit = j.type === 'revolute' ? 'rad' : 'm'
      params.push(
        `    ${k.toB}: { type: 'tag', dir: 'in', stType: 'BOOL', default: '', group: 'Comms', label: ${label(name, 'Command (to B)')},`,
        `      desc: 'TRUE moves to B (${num(j.max)} ${unit}), FALSE moves back to A (${num(j.min)} ${unit}). Empty: stays at A.' },`,
        `    ${k.atA}: { type: 'tag', dir: 'out', stType: 'BOOL', default: '', group: 'Comms', label: ${label(name, 'At A')},`,
        `      desc: 'TRUE while the joint is at A.' },`,
        `    ${k.atB}: { type: 'tag', dir: 'out', stType: 'BOOL', default: '', group: 'Comms', label: ${label(name, 'At B')},`,
        `      desc: 'TRUE while the joint is at B.' },`,
        `    ${k.time}: { type: 'number', default: ${num(c.time)}, min: 0.05, max: 60, step: 0.1, label: ${label(name, 'Stroke time (s)')},`,
        `      desc: 'Time to travel from A to B, and back.' },`,
      )
      calls.push(`    twoPositions(ctx, ${JSON.stringify(name)}, ${num(j.min)}, ${num(j.max)}, p.${k.toB}, p.${k.atA}, p.${k.atB}, p.${k.time})`)
    } else {
      // the joint's own speed is the most it runs at: a servo refuses a velocity past its maximum
      const maxRpm = Math.round((j.servo!.maxVelocity / RPM) * 1000) / 1000
      params.push(
        `    ${k.run}: { type: 'tag', dir: 'in', stType: 'BOOL', default: '', group: 'Comms', label: ${label(name, 'Run')},`,
        `      desc: 'TRUE spins the joint, FALSE stops it. Empty: it stays still.' },`,
        `    ${k.speed}: { type: 'tag', dir: 'in', stType: 'REAL', default: '', group: 'Comms', label: ${label(name, 'Speed (rpm)')}, setpointFor: '${k.rpm}',`,
        `      desc: 'The speed the PLC asks for, in rpm, up to ${num(maxRpm)}; negative turns the other way. Empty: the Speed below.' },`,
        `    ${k.atSpeed}: { type: 'tag', dir: 'out', stType: 'BOOL', default: '', group: 'Comms', label: ${label(name, 'At speed')},`,
        `      desc: 'TRUE while the joint runs at the speed asked for.' },`,
        `    ${k.rpm}: { type: 'number', default: ${num(maxRpm)}, min: 1, max: ${num(maxRpm)}, step: 10, label: ${label(name, 'Speed (rpm)')},`,
        `      desc: 'The speed when no speed tag is wired.' },`,
      )
      // the speed in force, which the copy's Speed field shows while the PLC sets it (the speed tag's setpointFor)
      calls.push(`    ctx.report('${k.rpm}', spin(ctx, ${JSON.stringify(name)}, ${num(j.servo!.maxVelocity)}, p.${k.run}, p.${k.speed}, p.${k.atSpeed}, p.${k.rpm}))`)
    }
  }
  const helpers: string[] = []
  if (posed.length > 0) {
    helpers.push(
      `// Moves a joint between A (min) and B (max) at a constant speed while the command tag says so, and reports`,
      `// the end it is at. ctx.joints holds the position this script last commanded.`,
      `function twoPositions(ctx, joint, a, b, toB, atA, atB, time) {`,
      `  const goB = toB ? ctx.readTag(toB) : false`,
      `  const now = Math.min(b, Math.max(a, ctx.joints[joint]))`,
      `  const target = goB ? b : a`,
      `  const stepSize = ((b - a) / Math.max(time, 0.05)) * ctx.dt`,
      `  // within one step (plus rounding) of the end: land on it exactly, so At A / At B turn on`,
      `  const next = Math.abs(target - now) <= stepSize * 1.001 ? target : now + Math.sign(target - now) * stepSize`,
      `  ctx.setJoint(joint, next)`,
      `  if (atA) ctx.writeTag(atA, next <= a)`,
      `  if (atB) ctx.writeTag(atB, next >= b)`,
      `}`,
      ``,
    )
  }
  if (spun.length > 0) {
    helpers.push(
      `// Runs a spinning joint's servo at the speed asked for while the run tag is TRUE, and stops it otherwise. The`,
      `// speed is the speed tag's when one is wired, else the placed copy's own, held to the joint's maximum (rad/s).`,
      `// Returns the speed asked for, in rpm.`,
      `function spin(ctx, joint, max, run, speedTag, atSpeed, rpm) {`,
      `  const s = ctx.servos[joint]`,
      `  s.power(true)`,
      `  const on = run ? ctx.readTag(run) === true : false`,
      `  const asked = speedTag ? ctx.readNumber(speedTag) : rpm`,
      `  const w = on && Number.isFinite(asked) ? Math.max(-max, Math.min(max, (asked * Math.PI) / 30)) : 0`,
      `  s.moveVelocity(w)`,
      `  if (atSpeed) ctx.writeTag(atSpeed, w !== 0 && Math.abs(s.velocity - w) <= Math.abs(w) * 0.02)`,
      `  return asked`,
      `}`,
      ``,
    )
  }
  if (gripped.length > 0) {
    helpers.push(
      `// Closes a gripper while its tag is TRUE, and reports whether it holds cargo (as of the tick before).`,
      `function grip(ctx, link, close, holding) {`,
      `  ctx.setGrip(link, close ? ctx.readTag(close) === true : false)`,
      `  if (holding) ctx.writeTag(holding, ctx.measured.grips[link] === true)`,
      `}`,
      ``,
    )
  }
  if (stocked.length > 0) {
    helpers.push(
      `// Asks a magazine node for one item on each rising edge of its tag, and reports what it holds. The magazine`,
      `// itself is run by the host: the stored items are real cargo, and they move with the node.`,
      `function magazine(ctx, link, dispense, count, empty) {`,
      `  if (dispense && ctx.rising(dispense)) ctx.dispense(link)`,
      `  const m = ctx.magazine(link)`,
      `  if (count) ctx.writeNumber(count, m ? m.count : 0)`,
      `  if (empty) ctx.writeTag(empty, m ? m.empty : false)`,
      `}`,
      ``,
    )
  }
  const text = [
    `// ${partName} - written by the Part Editor (PLC control of a joint, a grip area or a magazine). Changing a PLC`,
    `// control, a joint's limits, a grip area or a magazine there writes this script again. Once you edit it here,`,
    `// the Part Editor leaves it alone, and asks before a PLC control replaces it.`,
    `${CONFIG_PREFIX}${JSON.stringify(live)}`,
    // a line break in the kept script is escaped by the JSON, so it stays one line. U+2028 and U+2029 end a line
    // in a script too, and JSON leaves them as they are
    ...(previous ? [`${PREVIOUS_PREFIX}${JSON.stringify(previous).replace(/[\u2028\u2029]/g, (c) => (c === '\u2028' ? '\\u2028' : '\\u2029'))}`] : []),
    ``,
    ...helpers,
    `definePart({`,
    `  params: {`,
    ...params,
    `  },`,
    ...(posed.length > 0 ? [`  joints: ${JSON.stringify(posed)},`] : []),
    ...(spun.length > 0 ? [`  servos: ${JSON.stringify(spun)},`] : []),
    ...(gripped.length > 0 ? [`  grippers: ${JSON.stringify(gripped)},`] : []),
    `  step(ctx) {`,
    `    const p = ctx.params`,
    ...calls,
    `  },`,
    `})`,
  ].join('\n')
  return `${text}\n${SUM_PREFIX}${sumOf(text)}\n`
}

/**
 * The script to write for `config` in place of `current`. The script the panel first replaced travels with it: one
 * the panel did not write is kept in the new script, and comes back when `config` is empty.
 */
export function nextPanelScript(current: string, partName: string, config: JointPlcConfig, joints: readonly RigJoint[], links: readonly RigLink[] = [], keepPrevious = true): string {
  const previous = !keepPrevious ? null : readJointPlcConfig(current) ? readPreviousScript(current) : isReplaceableBehavior(current) ? null : current
  return jointPlcBehavior(partName, config, joints, links, previous)
}
