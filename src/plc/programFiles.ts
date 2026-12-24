// A program as files, one per top-level block: how a project folder keeps its program (core/project/projectFolder.ts,
// format 7). The program stays one string everywhere else (the store, a collab room, the engine). This split exists
// only on disk, so a diff, a merge or a folder conflict shows up on the POU that changed, and the file name says
// which grammar a file is in.
//
// Names. A POU, an INTERFACE or a CONFIGURATION is named for what it declares (`PalletTruck.st`). A block that declares
// no name is named for its keyword: `type.st` (a TYPE block), `var_global.st`, and `program.st`, the code outside every
// POU. A keyword is never an identifier, so these never collide with a POU's name. Identifiers are case-insensitive
// and so are some file systems, so a second file whose name differs only in case takes a `-2` suffix.
//
// The extension identifies the source language. The manifest holds the order.
//
// Order is the program's own, and the folder's manifest keeps it: PROGRAMs without a controller table run in the
// order they are written, and a global CONSTANT can only size an array with a constant written above it.
//
// One block, or source the block split cannot read (a POU half typed), is one file holding the source exactly.
// Several are written trimmed, and read back joined by a blank line (core/project/projectFolder.ts `joinProgramFiles`), which
// is the document model's normal form (plc/document.ts `flattenDocument`) with a closing newline.

import { declaredTypeName, parseDocument } from './document'
import type { StBlock } from './document'
import { controllerCompiler } from './controllerCompiler'
import { KEYWORDS } from './keywords'
import { matchInCode, triviaMask } from './sourceSplit'

/** One file of a split program: a file name (no directory) and its text. */
export interface ProgramFile {
  name: string
  text: string
}

const KEYWORD: Record<StBlock['kind'], string> = {
  type: 'type',
  global: 'var_global',
  functionBlock: 'function_block',
  function: 'function',
  program: 'program',
  programPou: 'program',
  configuration: 'configuration',
}

/** True when `text` holds a LADDER section: an `END_LADDER` in code, outside comments and strings. */
export function holdsLadder(text: string): boolean {
  return /\bEND_LADDER\b/i.test(text) && matchInCode(text, triviaMask(text), /\bEND_LADDER\b/i) !== null
}

// The compiler loads on demand, and a project opens and saves before it has. A name read only through it would come
// back empty then, and the folder's `Latch.st` would be rewritten as `function_block.st`. So the header is also read
// lexically here.

/** `text` with its comments and strings blanked. */
function codeOf(text: string): string {
  const mask = triviaMask(text)
  return Array.from({ length: text.length }, (_, i) => (mask[i] === 1 ? ' ' : text[i])).join('')
}

const HEADER = /^\s*(?:(USING)\b|(?:FUNCTION_BLOCK|FUNCTION|CLASS|INTERFACE|NAMESPACE)\s+(?:(?:ABSTRACT|FINAL|INTERNAL|PUBLIC|PRIVATE|PROTECTED)\s+)*([A-Za-z_]\w*(?:\s*\.\s*[A-Za-z_]\w*)*))/i

/** The name in a block's header, or '' when it declares none (yet). */
function headerName(text: string): string {
  const m = HEADER.exec(codeOf(text))
  if (!m) return ''
  if (m[1]) return 'USING'
  const name = m[2]!.replace(/\s/g, '')
  return KEYWORDS.has(name.toUpperCase()) ? '' : name
}

/** The diagram language `text` is written in, by its opening words. */
function diagramExtension(text: string): string {
  const code = codeOf(text)
  for (const m of code.matchAll(/\b(?:(INITIAL_STEP)\s+[A-Za-z_]\w*\s*:(?!=)|FBD\s+(?=([A-Za-z_]\w*)))/gi)) {
    if (m[1]) return 'sfc'
    if (!KEYWORDS.has(m[2]!.toUpperCase()) && !/\b(?:PROGRAM|FUNCTION_BLOCK)\s+$/i.test(code.slice(0, m.index))) return 'fbd'
  }
  return 'st'
}

/** Reading even a half-written document must not require a full parse of its POUs. */
function extension(text: string): string {
  if (holdsLadder(text)) return 'ld'
  if (!/\b(?:INITIAL_STEP|FBD)\b/i.test(text)) return 'st'
  return controllerCompiler()?.queryJson<{ ext: string }>(2, text, { kind: 'programFileExtension' })?.ext ?? diagramExtension(text)
}

function stem(block: StBlock): string {
  if (block.name !== '') return block.name
  if (block.kind === 'type') return declaredTypeName(block.text) || headerName(block.text) || KEYWORD.type
  // 'program' is code outside every POU, or source the split could not read
  return (block.kind !== 'program' && headerName(block.text)) || KEYWORD[block.kind]
}

/** The program `source` as files, in its own order. An empty program is no files. */
export function programFiles(source: string): ProgramFile[] {
  if (source.trim() === '') return []
  const blocks = parseDocument(source).blocks
  if (blocks.length <= 1) return [{ name: `${blocks[0] ? stem(blocks[0]) : KEYWORD.program}.${extension(source)}`, text: source }]
  const used = new Set<string>()
  return blocks.map((b) => {
    const base = stem(b)
    let name = base
    for (let n = 2; used.has(name.toLowerCase()); n++) name = `${base}-${n}`
    used.add(name.toLowerCase())
    return { name: `${name}.${extension(b.text)}`, text: `${b.text}\n` }
  })
}
