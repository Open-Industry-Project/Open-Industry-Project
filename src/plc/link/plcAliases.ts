// Pure PLC link contract, alias resolution, and wiring-name helpers.
// Kept separate from LocalPlcLink in plcLink.ts so editor metadata readers do not pull in the JS runtime host.

import type { ControllerLink } from '../../core/controller'
import type { SignalReader } from '../../core/signalImage'
import type { WatchAliases } from '../../core/watchKeys'
import { arrayAliasTarget, arrayPort, type ArrayPort } from '../arrayPorts'
import type { CompiledProgram, TagValue, TaskInfo, TaskRelease, VarInfo } from '../types'

export interface PlcLink {
  readonly inputs: string[]
  readonly outputs: string[]
  /** Output to input connections within this controller, by the program's declared names. */
  readonly links?: readonly ControllerLink[]
  /** snapshot of all variables, for a watch/monitor table */
  readonly watch: Readonly<Record<string, TagValue>>
  /** everything the controller holds, large arrays included (CompiledProgram.memory); a remote link may not have it */
  readonly memory?: Readonly<Record<string, TagValue>>
  step(inputs: Readonly<Record<string, TagValue>>, dt: number, inputsRev?: number, signals?: SignalReader): Record<string, TagValue>
  readonly tasks?: readonly TaskInfo[]
  stepTask?(index: number, inputs: Readonly<Record<string, TagValue>>, dt: number, inputsRev?: number, signals?: SignalReader, release?: TaskRelease): Record<string, TagValue>
  taskRan?(index: number): boolean
  readonly aliases?: ReadonlyMap<string, string>
  declaredKind?(name: string): ValueKind | undefined
}

/** What a value of a program is, as far as a part's declared type can be held against it. */
export type ValueKind = 'boolean' | 'number' | 'string'

export const PLAIN_KIND: Readonly<Record<string, ValueKind>> = {
  BOOL: 'boolean',
  SINT: 'number',
  INT: 'number',
  DINT: 'number',
  USINT: 'number',
  UINT: 'number',
  UDINT: 'number',
  REAL: 'number',
  LREAL: 'number',
  BYTE: 'number',
  WORD: 'number',
  DWORD: 'number',
  TIME: 'number',
  DATE: 'number',
  TOD: 'number',
  DT: 'number',
  STRING: 'string',
  WSTRING: 'string',
  USTRING: 'string',
  CHAR: 'string',
  WCHAR: 'string',
  UCHAR: 'string',
  ENUM: 'number',
}

/** Read the value kind each scene tag holds in `link`'s program, building `link.watch` at most once. */
export function valueKinds(link: Pick<PlcLink, 'watch' | 'aliases' | 'declaredKind'>): (tag: string) => ValueKind | undefined {
  let table: Readonly<Record<string, TagValue>> | null = null
  return (tag) => {
    const name = link.aliases?.get(tag) ?? tag
    const declared = link.declaredKind?.(name)
    if (declared !== undefined) return declared
    table ??= link.watch
    const v = table[name]
    return v === undefined ? undefined : (typeof v as ValueKind)
  }
}

const NO_ALIASES: ReadonlyMap<string, string> = new Map()

/** Bare names a controller that runs one program instance answers to (`Line.Run` -> `Run`). */
export function soleInstanceAliases(prog: Pick<CompiledProgram, 'tasks' | 'inputs' | 'outputs' | 'bindable' | 'watch'>): ReadonlyMap<string, string> {
  const instances = prog.tasks.flatMap((t) => t.programs)
  if (instances.length !== 1) return NO_ALIASES
  const prefix = `${instances[0]!}.`
  const P = prefix.toUpperCase()
  const names = [...prog.inputs, ...prog.outputs, ...prog.bindable, ...Object.keys(prog.watch)]
  const own = (n: string): boolean => n.toUpperCase().startsWith(P)
  const taken = new Set(names.filter((n) => !own(n)).map((n) => n.toUpperCase()))
  const out = new Map<string, string>()
  for (const n of names) {
    if (!own(n)) continue
    const bare = n.slice(prefix.length)
    if (bare === '' || taken.has(bare.toUpperCase()) || out.has(bare)) continue
    out.set(bare, n)
  }
  return out.size > 0 ? out : NO_ALIASES
}

type AliasSource = Pick<CompiledProgram, 'tasks' | 'inputs' | 'outputs' | 'bindable' | 'arrayPorts' | 'watch' | 'sharedWatchKeys' | 'instanceDeclares'>

/** Lazy view over {@link soleInstanceAliases} that materializes the full watch table only on demand. */
export class Aliases implements ReadonlyMap<string, string> {
  readonly declared: ReadonlyMap<string, string>
  #all: ReadonlyMap<string, string> | null = null
  readonly #anyRoot: boolean
  readonly #taken: ReadonlySet<string>

  constructor(
    private readonly prog: AliasSource,
    readonly prefix: string,
  ) {
    const P = prefix.toUpperCase()
    const own = (n: string): boolean => n.toUpperCase().startsWith(P)
    const names = [...prog.inputs, ...prog.outputs, ...prog.bindable]
    const shared = prog.sharedWatchKeys!()
    const taken = new Set([...names, ...shared].filter((n) => !own(n)).map((n) => n.toUpperCase()))
    const out = new Map<string, string>()
    for (const n of names) {
      if (!own(n)) continue
      const bare = n.slice(prefix.length)
      if (bare === '' || taken.has(bare.toUpperCase()) || out.has(bare)) continue
      out.set(bare, n)
    }
    this.declared = out
    this.#taken = taken
    this.#anyRoot = shared.some(own)
  }

  get built(): boolean {
    return this.#all !== null
  }

  #whole(): ReadonlyMap<string, string> {
    return (this.#all ??= soleInstanceAliases(this.prog))
  }

  barePort(key: string): string | undefined {
    if (!key.toUpperCase().startsWith(this.prefix.toUpperCase())) return undefined
    const bare = key.slice(this.prefix.length)
    if (this.#taken.has(bare.toUpperCase())) return undefined
    if (this.declared.has(bare)) return bare
    const port = arrayPort(this.prog.arrayPorts, key)
    if (port?.alias) return port.alias + key.slice(port.name.length)
    return undefined
  }

  get(bare: string): string | undefined {
    const bound = this.declared.get(bare)
    if (bound !== undefined) return bound
    const port = arrayPort(this.prog.arrayPorts, bare)
    if (port) return arrayAliasTarget(port, bare)
    if (this.#all) return this.#all.get(bare)
    if (bare === '' || this.#taken.has(bare.toUpperCase())) return undefined
    if (!this.#anyRoot && !this.prog.instanceDeclares!(this.prefix + bare)) return undefined
    return this.#whole().get(bare)
  }
  has(bare: string): boolean {
    return this.get(bare) !== undefined
  }
  get size(): number {
    return this.#whole().size
  }
  forEach(fn: (value: string, key: string, map: ReadonlyMap<string, string>) => void, thisArg?: unknown): void {
    this.#whole().forEach((v, k) => fn.call(thisArg, v, k, this))
  }
  entries(): MapIterator<[string, string]> {
    return this.#whole().entries()
  }
  keys(): MapIterator<string> {
    return this.#whole().keys()
  }
  values(): MapIterator<string> {
    return this.#whole().values()
  }
  [Symbol.iterator](): MapIterator<[string, string]> {
    return this.#whole()[Symbol.iterator]()
  }
}

export function aliasesOfProgram(prog: AliasSource): ReadonlyMap<string, string> {
  const instances = prog.tasks.flatMap((t) => t.programs)
  if (instances.length !== 1) return NO_ALIASES
  if (!prog.sharedWatchKeys || !prog.instanceDeclares) return soleInstanceAliases(prog)
  return new Aliases(prog, `${instances[0]!}.`)
}

export function declaredAliases(aliases: ReadonlyMap<string, string>): ReadonlyMap<string, string> {
  return aliases instanceof Aliases ? aliases.declared : aliases
}

export function watchAliasesOf(aliases: ReadonlyMap<string, string> | null | undefined): WatchAliases | undefined {
  if (!aliases) return undefined
  return { aliases, declared: declaredAliases(aliases), instance: aliases instanceof Aliases ? aliases.prefix : null }
}

export function withAliases(names: readonly string[], aliases: ReadonlyMap<string, string>): string[] {
  const bound = declaredAliases(aliases)
  if (bound.size === 0) return [...names]
  const bareOf = new Map([...bound].map(([bare, q]) => [q, bare]))
  return names.flatMap((n) => {
    const bare = bareOf.get(n)
    return bare === undefined ? [n] : [n, bare]
  })
}

export interface WiredBindings {
  inputs: string[]
  outputs: string[]
  links?: ControllerLink[]
  network?: { inputs: string[]; outputs: string[] }
  parameters?: Record<string, TagValue>
}

export const NO_WIRED_BINDINGS: WiredBindings = Object.freeze({ inputs: [], outputs: [] }) as WiredBindings

export interface WiringProgram {
  inputs: readonly string[]
  outputs: readonly string[]
  bindable: readonly string[]
  arrayPorts?: readonly ArrayPort[]
  aliases?: ReadonlyMap<string, string> | readonly (readonly [string, string])[]
  vars?: Readonly<Record<string, VarInfo>>
  varInfo?(name: string): VarInfo | undefined
}

export function boundNames(
  program: Pick<WiringProgram, 'inputs' | 'outputs' | 'bindable' | 'arrayPorts'>,
  aliases: ReadonlyMap<string, string>,
  wired: WiredBindings = { inputs: [], outputs: [] },
): { inputs: string[]; outputs: string[]; bindable: string[]; arrayPorts?: readonly ArrayPort[]; links?: readonly ControllerLink[] } {
  const bindableNames = withAliases(program.bindable, aliases)
  const bindable = new Set(bindableNames)
  const declaredIn = withAliases(program.inputs, aliases)
  const declaredOut = withAliases(program.outputs, aliases)
  const declared = new Set([...declaredIn, ...declaredOut])
  const extra = (names: readonly string[], dir: 'in' | 'out'): string[] => [...new Set(names)].filter(n => {
    if (declared.has(n)) return false
    if (bindable.has(n)) return true
    const array = arrayPort(program.arrayPorts, n)
    return !!array && (!array.dir || array.dir === dir)
  })
  const cells = (key: 'inputs' | 'outputs') =>
    wired.network?.[key].length ? wired[key].concat(wired.network[key]) : wired[key]
  const inputs = [...declaredIn, ...extra(cells('inputs'), 'in')]
  const taken = new Set(inputs)
  const outputs = [...declaredOut, ...extra(cells('outputs'), 'out').filter((n) => !taken.has(n))]
  return { inputs, outputs, bindable: bindableNames, ...(program.arrayPorts && { arrayPorts: program.arrayPorts }),
    ...(wired.links?.length ? { links: wired.links } : {}) }
}

export function validateProgramLinks(program: WiringProgram, links: readonly ControllerLink[], partWriters: readonly string[] = []): void {
  const a = program.aliases
  const aliases = a && ('get' in a ? declaredAliases(a) : new Map(a))
  const writers = new Set(partWriters.map(n =>
    arrayAliasTarget(arrayPort(program.arrayPorts, n), n) ?? aliases?.get(n) ?? n))
  const targets = new Set<string>()
  const inputs = new Set(program.inputs)
  const outputs = new Set(program.outputs)
  const locals = new Set(program.bindable)
  function endpoint(name: string, output: boolean): VarInfo['type'] {
    const names = output ? outputs : inputs
    const array = arrayPort(program.arrayPorts, name)
    const column = array && array.dir === (output ? 'out' : 'in') && name.startsWith(array.name + '[')
    const declared = (column || names.has(name)) && !aliases?.has(name) && !locals.has(name) && !name.startsWith('%')
    const info = declared ? program.varInfo?.(name) ?? program.vars?.[name] ?? (column ? { type: array.type, constant: false } : undefined) : undefined
    if (!info || info.constant || info.location) {
      throw new Error(`"${name}" must name a declared ${output ? 'VAR_OUTPUT' : 'VAR_INPUT'}. Use the exact name, including the program instance.`)
    }
    if (info.type === 'ENUM') throw new Error(`"${name}" is an enumeration. Link an elementary PLC variable instead.`)
    return info.type
  }
  for (const { from, to } of links) {
    const source = endpoint(from, true)
    const target = endpoint(to, false)
    if (source !== target) throw new Error(`"${from}" is ${source} and "${to}" is ${target}. A PLC link needs the same type at both ends.`)
    if (targets.has(to)) throw new Error(`More than one PLC link drives "${to}".`)
    if (writers.has(to)) throw new Error(`A part already writes "${to}". Disconnect it before linking this input.`)
    targets.add(to)
  }
}
