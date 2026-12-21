// User-defined data types: a named record of members (an IEC STRUCT), made, edited and deleted, and used as a
// tag's type - `Motor1 : MotorUDT;`, read as `Motor1.Run`.

import { controllerCompiler } from './controllerCompiler'
import { flattenDocument, parseDocument } from './document'
import { cachedSourceReader } from './sourceCache'

export interface UdtMember {
  name: string
  /** the type as written: `BOOL`, `DINT`, `REAL`, `STRING[20]`, another UDT's name... */
  type: string
  description?: string
}

export interface Udt {
  name: string
  members: UdtMember[]
  /** index of the `TYPE` block holding it (parseDocument's blocks) */
  block: number
}

/** Every UDT the program defines, in source order. Worked out once per text and shared: read it, never write to it. */
export const listUdts: (source: string) => readonly Udt[] = cachedSourceReader<readonly Udt[]>(source =>
  Object.freeze(controllerCompiler()?.queryJson<Udt[]>(3, source, { kind: 'list' }) ?? []),
)

/** The named type at the bottom of a type as written: `ARRAY[0..3] OF Zone` -> `Zone`, `STRING[20]` -> `STRING`. */
export function elementTypeName(type: string): string {
  let t = type.trim()
  for (;;) {
    const m = /^ARRAY\s*\[[^\]]*\]\s*OF\s+(.+)$/i.exec(t)
    if (!m) break
    t = m[1]!.trim()
  }
  return t.replace(/\s*[[(][^\])]*[\])]$/, '')
}

/** Why `udt` cannot be written, in a sentence, or null. */
export function udtError(source: string, udt: { name: string; members: UdtMember[] }, renaming: string | null = null): string | null {
  return controllerCompiler()?.queryJson<{ error: string | null }>(3, source, { kind: 'error', udt, renaming })?.error ?? null
}

function udtText(udt: { name: string; members: UdtMember[] }): string {
  const rows = udt.members.map((m) => `    ${m.name.trim()} : ${m.type.trim()};${m.description?.trim() ? ` (* ${m.description.trim().replace(/\*\)/g, '* )')} *)` : ''}`)
  return `TYPE\n  ${udt.name.trim()} : STRUCT\n${rows.join('\n')}\n  END_STRUCT;\nEND_TYPE`
}

/** `source` with a new UDT, as its own TYPE block before the program body. */
export function addUdt(source: string, udt: { name: string; members: UdtMember[] }): string {
  const blocks = parseDocument(source).blocks
  const body = blocks.findIndex((b) => b.kind === 'program')
  const next = [...blocks]
  next.splice(body < 0 ? blocks.length : body, 0, { kind: 'type', name: '', text: udtText(udt) })
  return flattenDocument({ blocks: next })
}

/** `source` with UDT `name` replaced by `udt` (renamed when the names differ). */
export function setUdt(source: string, name: string, udt: { name: string; members: UdtMember[] }): string {
  return controllerCompiler()?.queryJson<{ source: string }>(3, source, { kind: 'set', name, udt })?.source ?? source
}

/** `source` without UDT `name`; a TYPE block left with nothing else in it goes too. */
export function deleteUdt(source: string, name: string): string {
  return controllerCompiler()?.queryJson<{ source: string }>(3, source, { kind: 'delete', name })?.source ?? source
}
