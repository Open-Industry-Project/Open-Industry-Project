// CLI imports also accept plain JavaScript under the older behavior.ts filename.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { behaviorFileName, readBehaviorSource } from '../../src/core/parts/oipSource.ts'

// Reject a mixed folder before a build or a project copy writes its first file.
export function behaviorConflict(dir, file) {
  const other = file === 'behavior.oips' ? ['part.js', 'behavior.js', 'behavior.ts'] : ['behavior.oips']
  const conflict = other.find(name => existsSync(join(dir, name)))
  if (conflict) return `Cannot keep ${conflict} alongside ${file}. Keep only one source file.`
}

export function readPartBehavior(dir) {
  const js = ['behavior.js', 'behavior.ts'].find(name => existsSync(join(dir, name)))
  const oips = existsSync(join(dir, 'behavior.oips'))
  if (!js && !oips) return { error: 'no behavior.js, behavior.ts or behavior.oips in the folder', exit: 2 }
  const name = oips ? 'behavior.oips' : js
  const conflict = behaviorConflict(dir, name)
  if (conflict) return { name, error: conflict, exit: 1 }
  let source
  try { source = readFileSync(join(dir, name), 'utf8') }
  catch (e) { return { name, error: e.message, exit: 2 } }
  const result = readBehaviorSource(js ? source : undefined, oips ? source : undefined)
  if ('error' in result) return { name, error: result.error.replace('behavior.js', js ?? 'behavior.js'), exit: 1 }
  return { name, source, projectFile: behaviorFileName(source) }
}
