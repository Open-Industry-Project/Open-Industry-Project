// The IEC-text export target: thin wrapper over engine/plc-exchange.
// Uses explicit .js specifier so bare Node oracle scripts (oracle-matiec.mjs,
// oracle-strucpp.mjs) execute the exact same Rust implementation as the app.
import { callExchange } from './exchangeHost.js'

export interface IecTextOptions {
  /** name of the generated PROGRAM POU (IEC needs one; our program body is implicit) */
  programName?: string
  projectName?: string
  companyName?: string
  /** scan period of the generated TASK, in milliseconds */
  scanMs?: number
  /** false to omit the explanatory banner (the oracle writes its own) */
  banner?: boolean
}

export interface SplitProgram {
  types: string[]
  globals: string[]
  pous: { kind: 'fb' | 'func'; text: string }[]
  blocks: { kind: 'type' | 'global' | 'fb' | 'interface' | 'func' | 'declaration'; text: string }[]
  program: string
}

export interface LibraryBlock {
  kind: 'type' | 'global' | 'fb' | 'interface' | 'func' | 'declaration' | 'program' | 'configuration'
  text: string
}

export interface BodySection {
  keyword: string
  text: string
  asGlobal: string
  constant: boolean
  decls: { name: string; type: string }[]
}

export interface ControllerBody {
  blocks: LibraryBlock[]
  sections: BodySection[]
  statements: string
  configuration: string
  runners: string[]
  typeName: string
  shared: boolean
}

export function canonicalSyntax(text: string, opts: { iecText?: boolean } = {}): string {
  return callExchange<{ text: string }>(1, text, opts).text
}

export function splitProgram(src: string): SplitProgram {
  const r = callExchange<SplitProgram>(3, src)
  return { types: r.types, globals: r.globals, pous: r.pous, blocks: r.blocks, program: r.program }
}

export function splitLibrary(src: string): { blocks: LibraryBlock[]; rest: string } {
  const r = callExchange<{ blocks: LibraryBlock[]; rest: string }>(4, src)
  return { blocks: r.blocks, rest: r.rest }
}

export function oneGlobalBlock(globals: readonly string[]): string[] {
  return callExchange<{ globals: string[] }>(5, '', { globals }).globals
}

export function trailingConfiguration(rest: string): { body: string; configuration: string } | null {
  const r = callExchange<{ none?: boolean; body?: string; configuration?: string }>(6, rest)
  return r.none ? null : { body: r.body!, configuration: r.configuration! }
}

export function controllerBody(src: string): ControllerBody | null {
  const r = callExchange<{ none?: boolean } & ControllerBody>(7, src)
  return r.none
    ? null
    : {
        blocks: r.blocks,
        sections: r.sections,
        statements: r.statements,
        configuration: r.configuration,
        runners: r.runners,
        typeName: r.typeName,
        shared: r.shared,
      }
}

export function renderIecText(source: string, opts: IecTextOptions = {}): string {
  return callExchange<{ text: string }>(8, source, opts).text
}

export function declaredLibraryName(text: string, word: 'PROGRAM' | 'CONFIGURATION'): string {
  return callExchange<{ name: string }>(9, text, { word }).name
}
