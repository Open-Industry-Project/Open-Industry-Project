import { compile } from '../../plc/compile'
import { compiler } from '../../plc/rustCompiler'
import type { Build } from './programFacts'
import { checkOfAsk, factsOfAsk, organizerOfAsk, surfaceOfAsk, type ProgramMessage, type ProgramReply } from './programWorkerAsk'

/** The Problems panel often asks about the same program with different part tags. */
function cachedBuild(): Build {
  const built = new Map<string, ReturnType<Build>>()
  return (text) => {
    let b = built.get(text)
    if (!b) {
      try {
        b = { program: compile(text), error: null }
      } catch (error) {
        b = { program: null, error }
      }
      if (built.size >= 4) built.delete(built.keys().next().value!)
      built.set(text, b)
    }
    return b
  }
}

/** One session per worker in both hosts. Install the compiler before opening it. */
export function createProgramSession(): (message: ProgramMessage) => ProgramReply {
  const build = cachedBuild()
  let revision = 0
  let source = ''
  return (message) => {
    const start = performance.now()
    const { id, base, edit } = message
    if (!Number.isSafeInteger(id) || id <= revision) return { id, kind: 'resync' }
    if (message.source !== undefined) {
      if (typeof message.source !== 'string' || base !== undefined || edit !== undefined) return { id, kind: 'resync' }
      source = message.source
    } else {
      if (!revision || base !== revision) return { id, kind: 'resync' }
      if (edit !== undefined) {
        if (!edit || !Number.isSafeInteger(edit.from) || !Number.isSafeInteger(edit.to) || typeof edit.insert !== 'string' ||
          edit.from < 0 || edit.from > edit.to || edit.to > source.length) return { id, kind: 'resync' }
        const next = source.slice(0, edit.from) + edit.insert + source.slice(edit.to)
        compiler()?.noteEdit(source, next, edit)
        source = next
      }
    }
    revision = id
    const ask = { ...message, source }
    let reply: ProgramReply
    try {
      if (ask.kind === 'surface') reply = { id, kind: 'surface', answer: surfaceOfAsk(ask, (text) => build(text).program) }
      else if (ask.kind === 'check') reply = { id, kind: 'check', answer: checkOfAsk(ask) }
      else if (ask.kind === 'organizer') reply = { id, kind: 'organizer', answer: organizerOfAsk(ask) }
      else reply = { id, kind: 'facts', answer: factsOfAsk(ask, build) }
    } catch {
      // The caller can compute this answer on the page.
      reply = { id, kind: 'failed' }
    }
    reply.elapsedMs = performance.now() - start
    return reply
  }
}
