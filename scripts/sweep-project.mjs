import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { cliArgs } from './lib/cliArgs.mjs'
import { sweepProject } from './lib/projectSweep.mjs'

const usage = 'usage: npm run --silent sweep-project -- <project-folder|project.oip> <variants.json|-> [--jobs 1..8] [--seconds 10 | --test path.test.json] [--cargo 1,2] [--trace tag1,tag2]'
const valued = ['--jobs', '--seconds', '--test', '--cargo', '--trace']
const args = cliArgs({ valued }, usage)
if (args.includes('--help') || args.includes('-h')) {
  console.log(usage)
  console.log('Variants are a JSON array, for example [{"name":"baseline"},{"name":"fast","params":{"belt":{"speed":2}}}].')
  process.exit(0)
}

function json(path) {
  const text = readFileSync(path === '-' ? 0 : path, 'utf8')
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch (error) {
    throw Error(`${path} is not valid JSON. ${error.message}`)
  }
}

function options() {
  const paths = []
  const opts = new Map()
  for (let i = 0; i < args.length; i++) {
    const key = args[i]
    if (!valued.includes(key)) paths.push(key)
    else {
      if (opts.has(key)) throw Error(`Repeated option ${key}`)
      opts.set(key, args[++i])
    }
  }
  if (paths.length !== 2) throw Error(usage)
  const list = key => opts.get(key)?.split(',').map(s => s.trim())
  const cargo = list('--cargo')
  const trace = list('--trace')
  if (cargo?.includes('') || trace?.includes('')) throw Error('An empty sample time or tag was supplied')
  return {
    target: resolve(paths[0]), variants: json(paths[1]),
    jobs: opts.has('--jobs') ? Number(opts.get('--jobs')) : undefined,
    seconds: opts.has('--seconds') ? Number(opts.get('--seconds')) : undefined,
    test: opts.has('--test') ? json(opts.get('--test')) : undefined,
    cargo: cargo?.map(Number), trace,
  }
}

try {
  const report = await sweepProject(options())
  console.log(JSON.stringify(report))
  process.exitCode = report.exitCode
} catch (error) {
  console.log(JSON.stringify({ ok: false, exitCode: 2, error: error.message }))
  process.exitCode = 2
}
