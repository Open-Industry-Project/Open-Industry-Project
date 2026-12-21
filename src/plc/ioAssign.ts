// Giving the controller's tags I/O addresses: the program half of "Assign I/O" and "Import I/O list"
// (editor/program/ioAssign.ts is the scene half). Implemented in engine/plc-compiler/src/query/io_assign.rs.

import type { RegisterBase } from '../core/io/externalIo'
import { controllerCompiler } from './controllerCompiler'

/** One part parameter wired to a tag by name, and what it needs the tag's point to carry. `dir` is the part's. */
export interface IoTagUse {
  name: string
  dir: 'in' | 'out'
  length?: number
  stType?: 'BOOL' | 'INT' | 'DINT' | 'REAL' | 'STRING'
}

/** A tag given an address: `address` is canonical, and `type` is what to declare it as when the program does not. */
export interface IoAssignment {
  name: string
  address: string
  type: string
}

export interface IoSkip {
  name: string
  reason: string
}

export interface IoPlan {
  assignments: IoAssignment[]
  skipped: IoSkip[]
}

/** Which kind of controller the addresses are for. */
export type IoTarget = { kind: 'modbus-server' } | { kind: 'register-image'; base: RegisterBase }

export const SERVER_TARGET: IoTarget = Object.freeze({ kind: 'modbus-server' })

/** One row of an imported I/O list. `line` is 1-based, for a message. */
export interface IoListRow {
  name: string
  address: string
  line: number
}

/** "Assign I/O": an address for every tag the scene's parts are wired to by name. */
export function planIoAssignment(source: string, uses: readonly IoTagUse[], sceneAddresses: Iterable<string>, target: IoTarget = SERVER_TARGET): IoPlan {
  return controllerCompiler()?.queryJson<IoPlan>(4, source, {
    kind: 'planAssign',
    uses,
    sceneAddresses: [...sceneAddresses],
    target,
  }) ?? { assignments: [], skipped: [] }
}

/** "Import I/O list": the addresses a list gives, checked against the program and the parts before any is applied. */
export function planIoImport(source: string, uses: readonly IoTagUse[], rows: readonly IoListRow[], sceneAddresses: Iterable<string>, target: IoTarget = SERVER_TARGET): IoPlan {
  return controllerCompiler()?.queryJson<IoPlan>(4, source, {
    kind: 'planImport',
    uses,
    rows,
    sceneAddresses: [...sceneAddresses],
    target,
  }) ?? { assignments: [], skipped: [] }
}

/** The program with each assignment's tag declared at its address. */
export function locateTags(source: string, assignments: readonly IoAssignment[]): string {
  if (assignments.length === 0) return source
  return controllerCompiler()?.queryJson<{ source: string }>(4, source, { kind: 'locate', assignments })?.source ?? source
}

/** An I/O list as rows: CSV (comma, semicolon or tab separated) with a tag name and an IEC address on each row. */
export function parseIoList(text: string, unnamedPoints?: ReadonlySet<string>): { rows: IoListRow[]; problems: string[] } {
  return controllerCompiler()?.queryJson<{ rows: IoListRow[]; problems: string[] }>(4, text, {
    kind: 'parseList',
    ...(unnamedPoints ? { unnamedPoints: [...unnamedPoints] } : {}),
  }) ?? { rows: [], problems: [] }
}
