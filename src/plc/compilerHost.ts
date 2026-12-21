// Source replacements, token spans and parser records use UTF-16 indices.
import { createHostedProgram } from './hostedProgram'
import type { ProgramSurface } from './programSurface'
import type { CompilerHost, OutlineEntry, OutlineKind, SourceSectionInfo } from './rustCompiler'
import { sourceEdit, type SourceEdit } from './sourceEdit'
import type { CompiledProgram, Diagnostic, TaskInfo } from './types'

const utf8 = new TextDecoder()
const utf8Enc = new TextEncoder()

export interface CompiledSurfaceInfo {
  surface: ProgramSurface
  tasks: TaskInfo[]
  kinds: Record<string, 'boolean' | 'number' | 'string'>
}

const OUTLINE_KINDS: readonly (OutlineKind | undefined)[] = [
  undefined,
  'program',
  'functionBlock',
  'function',
  'class',
  'interface',
  'configuration',
  'type',
]

function units(text: string): Uint16Array {
  const source = new Uint16Array(text.length)
  for (let i = 0; i < text.length; i++) source[i] = text.charCodeAt(i)
  return source
}

export function compilerFrom(host: CompilerHost) {
  let base = '', revision = 0
  let pending: { text: string; edit: SourceEdit } | undefined
  return {
    compileProgram(text: string): CompiledProgram | undefined {
      return createHostedProgram(host, text)
    },
    held(text: string, apply: number, input: number, wide: number): Uint8Array[] {
      const bytes = host.held(units(text), apply, input, wide)
      if (!bytes?.length) throw Error('Missing PLC force bodies')
      const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      const bodies: Uint8Array[] = []
      for (let i = 0; i < bytes.length;) {
        const size = data.getUint32(i, true)
        i += 4
        if (!size || size > bytes.length - i) throw Error('Invalid PLC force body')
        bodies.push(bytes.subarray(i, i + size))
        i += size
      }
      return bodies
    },
    issues(text: string): Diagnostic[] | undefined {
      const words = host.issues(units(text))
      if (!words?.length) return
      const errors: Diagnostic[] = []
      for (let i = 0; i < words.length;) {
        const offset = words[i++]!, line = words[i++]!, col = words[i++]!, span = words[i++]!, size = words[i++]!
        if (!(size > 0) || size > words.length - i || offset > text.length) throw Error('Invalid diagnostic from PLC compiler')
        let message = ''
        for (let end = i + size; i < end;) message += String.fromCharCode(words[i++]!)
        // The two high bits distinguish configuration and code generation errors.
        const unsupported = span & 0x40000000 ? message : undefined
        if (unsupported) message = `the PLC engine does not run ${unsupported} yet`
        errors.push({ pos: { offset, line, col }, length: span & 0x3fffffff, message,
          ...(unsupported ? { unsupported } : {}), ...(span >>> 31 ? { origin: 'configuration' as const } : {}) })
      }
      return errors
    },
    build(text: string): Uint8Array | undefined {
      const result = host.build(units(text))
      return result?.length ? result : undefined
    },
    outline(text: string): OutlineEntry[] {
      const words = host.outline(units(text))
      const entries: OutlineEntry[] = []
      for (let i = 0; i + 5 < words.length; i += 6) {
        const kind = OUTLINE_KINDS[words[i]!]
        if (!kind) continue
        entries.push({
          kind,
          name: text.slice(words[i + 1]!, words[i + 2]!),
          start: words[i + 3]!,
          end: words[i + 4]!,
          line: words[i + 5]!,
        })
      }
      return entries
    },
    textRefs(text: string, name: string): { offset: number; line: number }[] {
      const words = host.textRefs(units(text), units(name))
      const refs: { offset: number; line: number }[] = []
      for (let i = 0; i + 1 < words.length; i += 2) {
        refs.push({ offset: words[i]!, line: words[i + 1]! })
      }
      return refs
    },
    sections(text: string): SourceSectionInfo | undefined {
      if (!host.sections) return
      const words = host.sections(units(text))
      if (words.length < 4) return
      const flags = words[0]!
      const cfgOff = words[1]!
      let idx = 2
      const nProgs = words[idx++]!
      const programTypes: string[] = []
      for (let i = 0; i < nProgs && idx + 1 < words.length; i++) {
        const s = words[idx++]!, e = words[idx++]!
        programTypes.push(text.slice(s, e))
      }
      const intervals: Record<string, number> = {}
      const nInt = idx < words.length ? words[idx++]! : 0
      for (let i = 0; i < nInt && idx + 2 < words.length; i++) {
        const ts = words[idx++]!, te = words[idx++]!, vo = words[idx++]!
        intervals[text.slice(ts, te)] = vo
      }
      return {
        hasError: (flags & 1) !== 0,
        hasConfiguration: (flags & 2) !== 0,
        configurationOffset: cfgOff === 0xffffffff ? null : cfgOff,
        hasTopLevelStatements: (flags & 4) !== 0,
        programTypes,
        intervals,
      }
    },
    located(text: string): Map<string, string> | undefined {
      if (!host.located) return
      const bytes = host.located(units(text))
      const out = new Map<string, string>()
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      for (let i = 0; i + 4 <= bytes.length;) {
        const alen = view.getUint32(i, true); i += 4
        const addr = utf8.decode(bytes.subarray(i, i + alen)); i += alen
        const nlen = view.getUint32(i, true); i += 4
        const name = utf8.decode(bytes.subarray(i, i + nlen)); i += nlen
        out.set(addr, name)
      }
      return out
    },
    sourceWords(text: string): { idents: ReadonlySet<string>; words: ReadonlySet<string> } | null | undefined {
      if (!host.sourceWords) return
      const bytes = host.sourceWords(units(text))
      if (!bytes.length || bytes[0] === 0) return null
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      const nIdents = view.getUint32(1, true)
      const nKws = view.getUint32(5, true)
      const idents = new Set<string>()
      const words = new Set<string>()
      let i = 9
      for (let k = 0; k < nIdents && i + 4 <= bytes.length; k++) {
        const len = view.getUint32(i, true); i += 4
        const s = utf8.decode(bytes.subarray(i, i + len)); i += len
        idents.add(s)
        words.add(s)
      }
      for (let k = 0; k < nKws && i + 4 <= bytes.length; k++) {
        const len = view.getUint32(i, true); i += 4
        const s = utf8.decode(bytes.subarray(i, i + len)); i += len
        words.add(s)
      }
      return { idents, words }
    },
    valueRefs(text: string): { name: string; from: number; to: number }[] | undefined {
      if (!host.valueRefs) return
      const words = host.valueRefs(units(text))
      const out: { name: string; from: number; to: number }[] = []
      for (let i = 0; i + 3 < words.length; i += 4) {
        const a = words[i]!, b = words[i + 1]!, c = words[i + 2]!, d = words[i + 3]!
        if (c !== 0xffffffff) {
          out.push({ name: `${text.slice(a, b)}.${text.slice(c, d)}`, from: a, to: d })
        } else {
          out.push({ name: text.slice(a, b), from: a, to: b })
        }
      }
      return out
    },
    surface(text: string, tags: readonly string[] = []): CompiledSurfaceInfo | undefined {
      if (!host.surface) return
      const bytes = host.surface(units(text), units(tags.join('\n')))
      if (!bytes.length) return
      return JSON.parse(utf8.decode(bytes)) as CompiledSurfaceInfo
    },
    queryJson<T>(op: number, text: string, args?: unknown): T | undefined {
      if (!host.queryJson) return
      const payload = args === undefined ? new Uint8Array(0) : utf8Enc.encode(JSON.stringify(args))
      const bytes = host.queryJson(op, units(text), payload)
      if (!bytes.length) return
      return JSON.parse(utf8.decode(bytes)) as T
    },
    // Only the validated document edit can skip the second string comparison.
    // A cached check or a transformed source can leave Rust on another revision.
    noteEdit(previous: string, text: string, edit: SourceEdit) {
      pending = revision && previous === base ? { text, edit } : undefined
    },
    lex(text: string) {
      let packet: Uint32Array | undefined
      if (revision && text.length >= 4096 && text.length <= 4 * 1024 * 1024) {
        const edit = pending?.text === text ? pending.edit : sourceEdit(base, text)
        pending = undefined
        if (edit.insert.length < text.length) {
          packet = host.edit(revision, edit.from, edit.to, units(edit.insert))
        }
      }
      if (!packet?.length) packet = host.read(units(text))
      if (packet[3]) {
        revision = packet[3]
        base = text
      }
      return packet.subarray(4, 4 + packet[0]!)
    },
    emit: (ir: Uint8Array) => host.emit(ir),
    plan: (input: Uint32Array) => host.plan(input),
  }
}
