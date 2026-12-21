// Lexical top-level ST block splitting shared by document.ts, controller.ts and programFiles.ts.
// Kept separate from exchange/exportText.ts so eager editor code does not pull in IEC export rendering.

/** A top-level block of a file that declares its own PROGRAMs or a CONFIGURATION. */
export interface LibraryBlock {
  kind: 'type' | 'global' | 'fb' | 'interface' | 'func' | 'declaration' | 'program' | 'configuration'
  text: string
}

const MASK_MEMO_MIN = 4096
const maskMemo: { src: string; mask: Uint8Array }[] = []

/** Mark every character inside a comment or string literal (follows lexer.ts rules). */
export function triviaMask(src: string): Uint8Array {
  if (src.length >= MASK_MEMO_MIN) {
    const at = maskMemo.findIndex((e) => e.src === src)
    if (at >= 0) return maskMemo[at]!.mask
    const mask = maskOf(src)
    maskMemo.unshift({ src, mask })
    if (maskMemo.length > 6) maskMemo.pop()
    return mask
  }
  return maskOf(src)
}

function maskOf(src: string): Uint8Array {
  const mask = new Uint8Array(src.length)
  const fill = (from: number, to: number): void => {
    for (let k = from; k < Math.min(to, src.length); k++) mask[k] = 1
  }
  let i = 0
  while (i < src.length) {
    const ch = src[i]!
    if (ch === '/' && src[i + 1] === '/') {
      const nl = src.indexOf('\n', i)
      const end = nl < 0 ? src.length : nl
      fill(i, end)
      i = end
      continue
    }
    if (ch === '(' && src[i + 1] === '*') {
      const close = src.indexOf('*)', i + 2)
      const end = close < 0 ? src.length : close + 2
      fill(i, end)
      i = end
      continue
    }
    if (ch === "'" || ch === '"') {
      let k = i + 1
      while (k < src.length && src[k] !== '\n') {
        if (src[k] === '$') { k += 2; continue }
        if (src[k] === ch) { k++; break }
        k++
      }
      fill(i, k)
      i = k
      continue
    }
    i++
  }
  return mask
}

function firstCode(src: string, mask: Uint8Array, from: number): number {
  let i = from
  while (i < src.length && (mask[i] === 1 || /\s/.test(src[i]!))) i++
  return i
}

/** Span of the first match of `re` at or after `from` that is not inside trivia. */
export function matchInCode(src: string, mask: Uint8Array, re: RegExp, from = 0): { start: number; end: number } | null {
  const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`)
  g.lastIndex = from
  for (let m = g.exec(src); m; m = g.exec(src)) {
    if (mask[m.index] !== 1) return { start: m.index, end: m.index + m[0].length }
  }
  return null
}

const LIBRARY_BLOCKS = [
  { open: /^CLASS\s+[A-Za-z_]/i, close: /\bEND_CLASS\b/i, kind: 'declaration' as const },
  { open: /^NAMESPACE\s+[A-Za-z_]/i, close: /\bEND_NAMESPACE\b/i, kind: 'declaration' as const },
  { open: /^USING\s+[A-Za-z_]/i, close: /;/, kind: 'declaration' as const },
  { open: /^TYPE\b/i, close: /\bEND_TYPE\b/i, kind: 'type' as const },
  { open: /^VAR_GLOBAL\b/i, close: /\bEND_VAR\b/i, kind: 'global' as const },
  { open: /^FUNCTION_BLOCK\b/i, close: /\bEND_FUNCTION_BLOCK\b/i, kind: 'fb' as const },
  { open: /^INTERFACE\s+[A-Za-z_]/i, close: /\bEND_INTERFACE\b/i, kind: 'interface' as const },
  { open: /^FUNCTION\b/i, close: /\bEND_FUNCTION\b/i, kind: 'func' as const },
  { open: /^PROGRAM\s+[A-Za-z_]/i, close: /\bEND_PROGRAM\b/i, kind: 'program' as const },
  { open: /^CONFIGURATION\s+[A-Za-z_]/i, close: /\bEND_CONFIGURATION\b/i, kind: 'configuration' as const },
]

function closeBlock(src: string, mask: Uint8Array, start: number, close: RegExp): number {
  if (!/^NAMESPACE\b/i.test(src.slice(start))) {
    const match = matchInCode(src, mask, close, start)
    if (!match) throw new Error(`unterminated block (expected ${close})`)
    return match.end
  }
  let depth = 1
  let at = start + 'NAMESPACE'.length
  while (depth) {
    const word = matchInCode(src, mask, /\b(?:NAMESPACE(?=\s+[A-Za-z_])|END_NAMESPACE)\b/i, at)
    if (!word) throw new Error('unterminated NAMESPACE')
    depth += word.end - word.start === 'NAMESPACE'.length ? 1 : -1
    at = word.end
  }
  return at
}

/** Split a file into its top-level blocks in source order, plus any trailing implicit program text. */
export function splitLibrary(src: string): { blocks: LibraryBlock[]; rest: string } {
  const mask = triviaMask(src)
  const blocks: LibraryBlock[] = []
  let at = 0
  for (;;) {
    const start = firstCode(src, mask, at)
    const block = LIBRARY_BLOCKS.find((b) => b.open.test(src.slice(start)))
    if (!block) break
    const close = closeBlock(src, mask, start, block.close)
    const next = firstCode(src, mask, close)
    const end = src[next] === ';' ? next + 1 : close
    blocks.push({ kind: block.kind, text: src.slice(at, end).trim() })
    at = end
  }
  return { blocks, rest: src.slice(at).trim() }
}

/** The name a PROGRAM or CONFIGURATION block declares, read past any leading comment. */
export function declaredLibraryName(text: string, word: 'PROGRAM' | 'CONFIGURATION'): string {
  const re = new RegExp(`\\b${word}\\s+([A-Za-z_]\\w*)`, 'i')
  const m = matchInCode(text, triviaMask(text), re)
  return m ? re.exec(text.slice(m.start, m.end))![1]! : ''
}

/** Split a CONFIGURATION written after top-level code outside every POU. */
export function trailingConfiguration(rest: string): { body: string; configuration: string } | null {
  const m = matchInCode(rest, triviaMask(rest), /\bCONFIGURATION\s+[A-Za-z_]\w*\s+(?:VAR_GLOBAL|RESOURCE|TASK|PROGRAM)\b/i)
  return m ? { body: rest.slice(0, m.start).trim(), configuration: rest.slice(m.start).trim() } : null
}
