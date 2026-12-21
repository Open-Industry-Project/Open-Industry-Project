import { ifNotIn, snippetCompletion } from '@codemirror/autocomplete'
import { javascript } from '@codemirror/lang-javascript'
import { StreamLanguage } from '@codemirror/language'
import { tags } from '@lezer/highlight'
import { isOipScript } from '../../core/parts/oipSource'
import { laneCounter } from './oipTemplates'

interface OipState {
  pending: '' | 'fn' | 'record' | 'member' | 'mesh'
  records: string[]
}

// Keep completion local to the cursor even in a file with thousands of declarations.
const statements = [
  snippetCompletion(laneCounter('#{16}'), { label: 'laneCounter', detail: '[bool; N] -> [dint; N]', type: 'snippet' }),
  snippetCompletion('input #{request}: #{bool} = "#{Request}";', { label: 'input', detail: 'T', type: 'keyword' }),
  snippetCompletion('input #{eyes}: [#{bool}; #{16}] = "#{Eye}";', { label: 'input', detail: '[T; N]', type: 'keyword' }),
  snippetCompletion('output #{busy}: #{bool} = "#{Busy}";', { label: 'output', detail: 'T', type: 'keyword' }),
  snippetCompletion('output #{lamps}: [#{bool}; #{16}] = "#{Lamp}";', { label: 'output', detail: '[T; N]', type: 'keyword' }),
  snippetCompletion('record #{Lane} { #{active}: #{bool} }', { label: 'record', type: 'keyword' }),
  snippetCompletion('state #{active}: #{bool} = #{false};', { label: 'state', detail: 'T', type: 'keyword' }),
  snippetCompletion('state #{flags}: [#{bool}; #{16}] = [#{false}; #{16}];', { label: 'state', detail: '[T; N]', type: 'keyword' }),
  snippetCompletion('for #{i} in 0..len(#{eyes}) {\n\t#{}\n}', { label: 'for', detail: '0..len(...)', type: 'keyword' }),
  snippetCompletion('next #{active} = #{request};', { label: 'next', detail: 'state', type: 'keyword' }),
  snippetCompletion('next #{flags}[#{i}] = #{eyes}[#{i}];', { label: 'next', detail: 'state[i]', type: 'keyword' }),
  snippetCompletion('write #{busy} = #{active};', { label: 'write', detail: 'output', type: 'keyword' }),
  snippetCompletion('write #{lamps}[#{i}] = #{flags}[#{i}];', { label: 'write', detail: 'output[i]', type: 'keyword' }),
]
const expressions = [
  snippetCompletion('previous(#{busy})', { label: 'previous', detail: '(output)', type: 'function' }),
  snippetCompletion('previous(#{lamps})[#{i}]', { label: 'previous', detail: '(output)[i]', type: 'function' }),
  snippetCompletion('driven(#{request})', { label: 'driven', detail: '(input)', type: 'function' }),
  snippetCompletion('driven(#{eyes})[#{i}]', { label: 'driven', detail: '(input)[i]', type: 'function' }),
  snippetCompletion('len(#{eyes})', { label: 'len', type: 'function' }),
]
const portTypes = ['bool', 'int', 'dint', 'real', 'number'].map(label => ({ label, type: 'type' }))
const autocomplete = ifNotIn(['comment', 'string'], ctx => {
  const word = ctx.matchBefore(/[A-Za-z_][A-Za-z0-9_]*/)
  if (!word && !ctx.explicit) return null
  if (ctx.matchBefore(/[\w\]]\.\w*/)) return null
  const port = ctx.matchBefore(/\b(?:input|output)\s+\w+\s*:\s*\[?\s*\w*/)
  const start = ctx.matchBefore(/(?:^|[;{}])\s*\w*/)
  return { from: word?.from ?? ctx.pos, options: port ? portTypes : start ? statements : expressions, validFor: /^\w*$/ }
})

// Colour incomplete drafts without running the compiler on each keystroke.
const oip = StreamLanguage.define<OipState>({
  name: 'oip',
  languageData: { commentTokens: { line: '//' }, autocomplete },
  tokenTable: { call: tags.function(tags.variableName) },
  startState: () => ({ pending: '', records: [] }),
  token(stream, state) {
    if (stream.eatSpace()) return null
    if (stream.match('//')) {
      stream.skipToEnd()
      return 'comment'
    }
    const pending = state.pending
    state.pending = ''
    if (stream.match(/^"(?:[^"\\]|\\.)*"?/)) return 'string'
    if (stream.match('..') || stream.match('->')) return 'operator'
    // In 0..len(rows) both dots belong to the range.
    if (stream.match(/^(?:\d+(?:\.(?!\.)\d*)?|\.\d+)(?:[eE][+-]?\d+)?/)) return 'number'
    if (stream.match('.')) {
      state.pending = 'member'
      return 'punctuation'
    }
    if (stream.match(/^[A-Za-z_][A-Za-z0-9_]*/)) {
      const word = stream.current()
      if (pending === 'member' || pending === 'mesh') return 'variableName'
      if (pending === 'fn') return 'call'
      if (pending === 'record') {
        state.records.push(word)
        return 'typeName'
      }
      if (word === 'record' || word === 'fn') {
        state.pending = word
        return 'keyword'
      }
      // The name after a drawing command identifies a mesh, even before "(".
      if (/^(?:mesh|lathe|box|bevelBox|vertex|triangle|quad|instance|sweep|loft|extrude|transform)$/.test(word)) {
        state.pending = 'mesh'
        return 'keyword'
      }
      if (/^(?:true|false)$/.test(word)) return 'bool'
      if (/^(?:bool|int|dint|real|number|enum|string|color|numberList|partRef|vec3|mat3|quat)$/.test(word) || state.records.includes(word)) return 'typeName'
      if (/^(?:oip|passive|input|output|param|state|edge|timer|next|write|machine|when|component|controller|drawing|unit|geometry|joint|beam|drive|encoder|lamp|at|parent|repeat|by|centered|visual|let|for|while|return|draw|place|if|else)$/.test(word))
        return 'keyword'
      // Names like length are also common part parameters.
      if (stream.match(/^\s*\(/, false)) return 'call'
      if (word === 'in') return 'keyword'
      return 'variableName'
    }
    if (stream.match(/^[=<>!+*/%&|^?-]/)) return 'operator'
    stream.next()
    return 'punctuation'
  },
})

export function behaviorLanguage(source: string) {
  return isOipScript(source) ? oip : javascript()
}
