// Expand a xacro robot description into URDF via Rust (engine/model-import/src/xacro.rs).
// XacroError, XACRO_YAML_TAGS and xacroArgChoices stay pure TS so eager importers do not pull in the Wasm module.

import { rustExpandXacroStep, rustIsXacroEntry, rustIsXacroText } from './geometry/modelImportKernel'
import { parseXml, xmlKid, type XmlNode } from './xml'

export interface XacroFiles {
  /** every file the folder holds, by its path from the top of the pick (forward slashes) */
  paths: readonly string[]
  /** a file's text by its path, or undefined when the folder has none */
  read(path: string): string | undefined
  /** YAML text as a value; core carries no YAML reader, so the caller gives one */
  parseYaml(text: string): unknown
}

/** Why a description could not be expanded. */
export class XacroError extends Error {
  /** the arguments' values when the expansion stopped, defaults included (expandXacro fills it in) */
  args: Record<string, string> = {}
  constructor(
    readonly code: 'missing-file' | 'missing-package' | 'missing-arg' | 'expression' | 'macro' | 'unsupported' | 'not-xml',
    message: string,
    readonly detail: { path?: string; arg?: string } = {},
  ) {
    super(message)
    this.name = 'XacroError'
  }
}

export interface XacroResult {
  /** the expanded `<robot>`, as plain URDF */
  robot: XmlNode
  /** every argument the description declared, with the value it was expanded with */
  args: Record<string, string>
}

/** The YAML tags xacro's load_yaml reads: `!degrees` converts to radians, `!radians` keeps the number. */
export const XACRO_YAML_TAGS: { tag: string; resolve: (text: string) => number }[] = [
  { tag: '!degrees', resolve: (text) => (Number(text) * Math.PI) / 180 },
  { tag: '!radians', resolve: (text) => Number(text) },
]

/** Is this text a xacro document: one that declares the xacro namespace, uses its elements, or has `${...}`? */
export function isXacroText(text: string): boolean {
  return rustIsXacroText(text)
}

/** Is a xacro document a robot to import, rather than a library of macros for one? */
export function isXacroEntry(text: string): boolean {
  return rustIsXacroEntry(text)
}

/** The ROS packages in a folder: each package.xml's `<name>`, mapped to the folder holding it. */
export function xacroPackages(files: Pick<XacroFiles, 'paths' | 'read'>): Map<string, string> {
  const out = new Map<string, string>()
  for (const p of files.paths) {
    if (!/(^|\/)package\.xml$/i.test(p)) continue
    const text = files.read(p)
    if (text === undefined) continue
    try {
      const name = xmlKid(parseXml(text, 'package.xml'), 'name')?.text.trim()
      if (name && !out.has(name)) out.set(name, dirOf(p))
    } catch {
      // not a package manifest after all
    }
  }
  return out
}

/** Expand the xacro document `root` (a path in `files`) with `args` set, into URDF. Throws XacroError. */
export function expandXacro(root: string, files: XacroFiles, args: Readonly<Record<string, string>> = {}): XacroResult {
  const packages: Record<string, string> = {}
  for (const [k, v] of xacroPackages(files)) packages[k] = v

  const fileCache: Record<string, string | null> = {}
  const yamlCache: Record<string, { kind: 'ok'; value: unknown } | { kind: 'error'; message: string } | { kind: 'missing' }> = {}
  const maxSteps = files.paths.length * 2 + 256

  for (let i = 0; i < maxSteps; i++) {
    const step = rustExpandXacroStep({
      root,
      paths: files.paths,
      packages,
      args,
      files: fileCache,
      yamls: yamlCache,
    })
    if (step.status === 'ok') return { robot: step.robot as XmlNode, args: step.args }
    if (step.status === 'need-file') {
      const text = files.read(step.path)
      fileCache[step.path] = text === undefined ? null : text
      continue
    }
    if (step.status === 'need-yaml') {
      const text = files.read(step.path)
      if (text === undefined) {
        yamlCache[step.path] = { kind: 'missing' }
      } else {
        try {
          yamlCache[step.path] = { kind: 'ok', value: toJsonValue(files.parseYaml(text)) }
        } catch (e) {
          yamlCache[step.path] = { kind: 'error', message: (e as Error).message }
        }
      }
      continue
    }
    const err = new XacroError(step.code as XacroError['code'], step.message, {
      ...(step.path !== undefined ? { path: step.path } : {}),
      ...(step.arg !== undefined ? { arg: step.arg } : {}),
    })
    err.args = step.args
    throw err
  }
  throw new XacroError('macro', `xacro expansion of ${root} exceeded step limit`)
}

/** Values an argument can take when a missing-file error points into a variant directory. */
export function xacroArgChoices(error: XacroError, paths: readonly string[]): { arg: string; value: string; choices: string[] } | null {
  if (error.code !== 'missing-file' || !error.detail.path) return null
  const segs = error.detail.path.split('/')
  for (const [arg, value] of Object.entries(error.args)) {
    if (!value) continue
    const i = segs.findIndex((s) => s === value || s.replace(/\.[^.]+$/, '') === value)
    if (i < 0) continue
    const before = segs.slice(0, i).join('/')
    const after = segs.slice(i + 1).join('/')
    const ext = /\.[^.]+$/.exec(segs[i]!)?.[0] ?? ''
    const choices = new Set<string>()
    for (const p of paths) {
      const ps = p.split('/')
      if (ps.length !== segs.length || ps.slice(0, i).join('/') !== before || ps.slice(i + 1).join('/') !== after) continue
      const seg = ps[i]!
      if (ext && !seg.endsWith(ext)) continue
      choices.add(ext ? seg.slice(0, -ext.length) : seg)
    }
    if (choices.size > 0) return { arg, value, choices: [...choices].sort(naturalOrder) }
  }
  return null
}

/** The on/off arguments whose opposite value adds or removes a link or joint. */
export function xacroSwitches(root: string, files: XacroFiles, result: XacroResult): Record<string, boolean> {
  const shape = (robot: XmlNode): string =>
    robot.children
      .filter((c) => c.name === 'link' || c.name === 'joint')
      .map((c) => `${c.name} ${c.attrs.name ?? ''}`)
      .sort()
      .join('\n')
  const base = shape(result.robot)
  const out: Record<string, boolean> = {}
  for (const [name, value] of Object.entries(result.args)) {
    const on = /^true$/i.test(value) ? true : /^false$/i.test(value) ? false : null
    if (on === null) continue
    try {
      if (shape(expandXacro(root, files, { ...result.args, [name]: on ? 'false' : 'true' }).robot) !== base) out[name] = on
    } catch {
      // the other value does not build a robot from this folder, so it is no choice
    }
  }
  return out
}

const naturalOrder = (a: string, b: string): number => a.localeCompare(b, undefined, { numeric: true })

const dirOf = (p: string): string => p.split('/').slice(0, -1).join('/')

function toJsonValue(v: unknown): unknown {
  if (v === null || v === undefined) return null
  if (typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean') return v
  if (Array.isArray(v)) return v.map(toJsonValue)
  if (typeof v === 'object') {
    const d: Record<string, unknown> = {}
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) d[k] = toJsonValue(x)
    return d
  }
  return String(v)
}
