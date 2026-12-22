/** The day support for JavaScript parts ends (ISO date). The app's warnings and the agent guidance state it. */
export const JS_PARTS_END = '2027-02-01'

/** A new catalog part and an imported rig without a controller start from the same cached source. */
export const EMPTY_OIP_PART = `oip NewPart {
  // Edit links and joints in the Inspector. Replace passive with components or control logic.
  passive;
}
`

/** Folder files and embedded packages use the same source marker. */
export function isOipScript(source: string): boolean {
  let text = source.trimStart()
  while (text.startsWith('//')) {
    const end = text.search(/[\r\n]/)
    if (end < 0) return false
    text = text.slice(end + 1).trimStart()
  }
  return /^oip\b/.test(text)
}

export function behaviorFileName(source: string): 'behavior.oips' | 'behavior.js' {
  return isOipScript(source) ? 'behavior.oips' : 'behavior.js'
}

/** An incomplete edit in an OIP file must never be evaluated as JavaScript. */
export function readBehaviorSource(js: string | undefined, oips: string | undefined): { source: string } | { error: string } {
  if (oips !== undefined) {
    if (js !== undefined) return { error: 'Found both behavior.oips and behavior.js. Keep only one behavior file.' }
    if (!isOipScript(oips)) return { error: 'Expected behavior.oips to start with oip followed by a name and {.' }
    return { source: oips }
  }
  if (js === undefined) return { error: 'behavior.js or behavior.oips not found' }
  if (isOipScript(js)) return { error: 'Save OIP Script as behavior.oips instead of behavior.js.' }
  return { source: js }
}
