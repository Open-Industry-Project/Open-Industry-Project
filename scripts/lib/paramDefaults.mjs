// A part's param defaults set in its behavior script, for edit-rig --defaults. The params are declared in the script's
// `definePart({ params: { ... } })`, so a default is set by replacing the text of that one `default:` value and nothing
// else: comments, layout and code stay as they are. The script is read with the TypeScript parser, never evaluated.

import ts from 'typescript'

/** A default that cannot be set: the message says why, in terms of the script. */
export class DefaultsError extends Error {}

const nameOf = (n) => (ts.isIdentifier(n) || ts.isStringLiteral(n) || ts.isNumericLiteral(n) ? n.text : undefined)
const propIn = (obj, name) => obj.properties.find((p) => ts.isPropertyAssignment(p) && nameOf(p.name) === name)

/**
 * `source` with each param in `values` given its new default, and what changed: { text, changes: [{ key, from, to }] }.
 * A value is written as JSON. A param whose spec has no `default` gets one. Throws DefaultsError when the script has
 * no single `definePart({ params: { ... } })` written as object literals, or names no such param.
 */
export function setParamDefaults(source, values) {
  const sf = ts.createSourceFile('behavior.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const calls = []
  const visit = (n) => {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'definePart') calls.push(n)
    ts.forEachChild(n, visit)
  }
  visit(sf)
  if (calls.length !== 1) throw new DefaultsError(calls.length === 0 ? 'the script has no definePart(...) call' : `the script has ${calls.length} definePart(...) calls; give one`)
  const def = calls[0].arguments[0]
  if (!def || !ts.isObjectLiteralExpression(def)) throw new DefaultsError('definePart is not given an object literal, so its params cannot be found in the text')
  const params = propIn(def, 'params')
  if (!params) throw new DefaultsError('definePart declares no params')
  if (!ts.isObjectLiteralExpression(params.initializer)) throw new DefaultsError('params is not written as an object literal in definePart, so a default cannot be set in the text: change the script itself')
  const known = params.initializer.properties.map((p) => (p.name ? nameOf(p.name) : undefined)).filter(Boolean)
  const edits = [] // { start, end, text }
  const changes = []
  for (const [key, value] of Object.entries(values)) {
    const prop = propIn(params.initializer, key)
    if (!prop) throw new DefaultsError(`the part has no param "${key}" written in definePart's params (it has: ${known.join(', ') || 'none'})`)
    if (!ts.isObjectLiteralExpression(prop.initializer)) throw new DefaultsError(`param "${key}" is not written as an object literal, so its default cannot be set in the text`)
    const json = JSON.stringify(value)
    const d = propIn(prop.initializer, 'default')
    if (d) {
      const from = d.initializer.getText(sf)
      edits.push({ start: d.initializer.getStart(sf), end: d.initializer.end, text: json })
      changes.push({ key, from: compact(from), to: json })
    } else {
      // a spec with no default gets one as its first field
      const at = prop.initializer.getStart(sf) + 1
      edits.push({ start: at, end: at, text: ` default: ${json},` })
      changes.push({ key, from: undefined, to: json })
    }
  }
  let text = source
  for (const e of edits.sort((a, b) => b.start - a.start)) text = text.slice(0, e.start) + e.text + text.slice(e.end)
  return { text, changes }
}

/** a value's text on one line, for the old -> new line */
function compact(text) {
  try {
    return JSON.stringify(JSON.parse(text))
  } catch {
    return text.replace(/\s+/g, ' ')
  }
}
