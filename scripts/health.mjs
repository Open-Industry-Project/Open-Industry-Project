// Collect static runtime imports during lint so the CI check parses each file once.
import { ESLint } from 'eslint'
import { readFileSync, writeFileSync } from 'node:fs'
import { posix, relative, sep } from 'node:path'

const local = path => relative(process.cwd(), path).split(sep).join('/')
const imports = new Map()
const collectImports = {
  create(context) {
    const file = local(context.filename)
    const targets = []
    imports.set(file, targets)
    function add(node) {
      const source = node.source?.value
      if (!source?.startsWith('.') || node.importKind === 'type' || node.exportKind === 'type') return
      if (node.specifiers?.length && node.specifiers.every(s => s.importKind === 'type' || s.exportKind === 'type')) return
      targets.push(posix.join(posix.dirname(file), source))
    }
    return { ImportDeclaration: add, ExportNamedDeclaration: add, ExportAllDeclaration: add }
  },
}

const eslint = new ESLint({
  overrideConfig: {
    files: ['src/**/*.{ts,tsx}'],
    ignores: ['**/*.test.ts', '**/*.test.tsx'],
    plugins: { health: { rules: { imports: collectImports } } },
    rules: { 'health/imports': 'error' },
  },
})
const results = await eslint.lintFiles(['src'])
console.log((await eslint.loadFormatter('stylish')).format(results))

function resolve(path) {
  const base = path.replace(/\.jsx?$/, '')
  return [path, base + '.ts', base + '.tsx', base + '/index.ts', base + '/index.tsx'].find(f => imports.has(f))
}
const graph = new Map([...imports].map(([file, paths]) => [file, paths.map(resolve).filter(Boolean)]))

// Two passes in opposite directions group all files that can reach one another.
function cycles(graph) {
  const reverse = new Map([...graph.keys()].map(f => [f, []]))
  const seen = new Set()
  const order = []
  function visit(file) {
    if (seen.has(file)) return
    seen.add(file)
    for (const next of graph.get(file)) {
      reverse.get(next).push(file)
      visit(next)
    }
    order.push(file)
  }
  for (const file of graph.keys()) visit(file)
  const groups = []
  function collect(file, group) {
    if (!seen.delete(file)) return
    group.push(file)
    for (const next of reverse.get(file)) collect(next, group)
  }
  for (const file of order.reverse()) {
    if (!seen.has(file)) continue
    const group = []
    collect(file, group)
    if (group.length > 1 || graph.get(file).includes(file)) groups.push(group.sort().join(', '))
  }
  return groups.sort()
}

const hooks = []
for (const result of results) {
  for (const warning of result.messages) {
    if (warning.ruleId === 'react-hooks/exhaustive-deps') hooks.push(local(result.filePath) + ' ' + warning.message.split('. ')[0])
  }
}
const current = { cycles: cycles(graph), hooks: hooks.sort() }
const baseline = new URL('./health-baseline.json', import.meta.url)
const update = process.argv.includes('--update')
const previous = JSON.parse(readFileSync(baseline, 'utf8'))
if (results.some(r => r.errorCount)) process.exitCode = 1
for (const [key, entries] of Object.entries(current)) {
  const remaining = [...previous[key]]
  console.log(key, entries.length, '(baseline', remaining.length + ')')
  for (const entry of entries) {
    const index = remaining.indexOf(entry)
    if (index !== -1) remaining.splice(index, 1)
    else {
      console.error('New ' + key + ' finding:', entry)
      process.exitCode = 1
    }
  }
  if (remaining.length && !update) console.log('Resolved ' + key + ' findings:', remaining.length, '- refresh with npm run health -- --update')
}
// A routine refresh can remove resolved findings only.
if (update && !process.exitCode) writeFileSync(baseline, JSON.stringify(current, null, 2) + '\n')
