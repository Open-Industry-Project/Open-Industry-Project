// What physically happens on a project's line: run its scene and its own program headless and list the FLOW FACTS
// (src/core/flow/flowFacts.ts, docs/project-tests.md "Flow facts") - boxes dropped to the floor or lost off the world,
// boxes tipped, sensor beams flickering (with the tags that toggled), boxes sitting still on a running conveyor.
//
//   npm run check-flow -- <project-folder> [--test <name-or-path>] [--seconds 30] [--input <tag>=<value>[@<t>]]... [--json]
//
// Facts, not verdicts: an accumulating line holds boxes still on purpose, and that is listed too, for the reader to
// weigh. `--input` sets a program input the way a test's `inputs` do (a Start press: `--input Start=true@0.5
// --input Start=false@1`); with none the program runs on what the scene's own parts tell it. `--test` runs a test's
// timeline instead: its inputs, the parts it uses and its faults, for its duration, without its checks. It is named as
// `test-project --only` names one (a file in tests/, a display name, or a spec's path such as controls/x.test.json);
// --seconds and --input still apply on top of it.
// Exit 0 = it ran (whatever the facts), 2 = usage, 3 = the project does not load or cannot run.

import { statSync } from 'node:fs'
import { viteKit } from './lib/projectTestVite.mjs'
import { readTestFolder } from './lib/projectTestRun.mjs'
import { pickFolderTests } from './lib/projectTests.mjs'
import { splitEqualsArgs } from './lib/cliArgs.mjs'

const args = splitEqualsArgs()
const USAGE = 'usage: npm run check-flow -- <project-folder> [--test <name-or-path>] [--seconds 30] [--input <tag>=<value>[@<t>]]... [--json]'
const EXIT_USAGE = 2
const EXIT_UNRUNNABLE = 3
const valued = new Set(['--seconds', '--input', '--test'])
if (args.includes('--help') || args.includes('-h')) {
  console.log(USAGE)
  process.exit(0)
}
for (const a of args) {
  if (a.startsWith('--') && !valued.has(a) && a !== '--json') {
    console.error(`✗ unknown option ${a}\n${USAGE}`)
    process.exit(EXIT_USAGE)
  }
}
const flag = (name) => {
  const i = args.indexOf(name)
  return i >= 0 ? (args[i + 1] ?? null) : null
}
const testName = flag('--test')
const givenSeconds = flag('--seconds') === null ? null : Number(flag('--seconds'))
const json = args.includes('--json')
const target = args.find((a, i) => !a.startsWith('--') && !valued.has(args[i - 1]))

// --input Tag=value[@t], repeatable: true/false, or a number; at t (s), default 0
const inputs = []
for (let i = 0; i < args.length; i++) {
  if (args[i] !== '--input') continue
  const m = /^([^=@]+)=([^@]+)(?:@([0-9.]+))?$/.exec(args[i + 1] ?? '')
  const raw = m?.[2]?.trim()
  const value = raw === 'true' ? true : raw === 'false' ? false : Number(raw)
  const at = m?.[3] === undefined ? 0 : Number(m[3])
  if (!m?.[1].trim() || !raw || !Number.isFinite(at) || (typeof value === 'number' && !Number.isFinite(value))) {
    console.error(`✗ --input ${args[i + 1] ?? ''}: expected <tag>=<true|false|number>[@<seconds>]`)
    process.exit(EXIT_USAGE)
  }
  inputs.push({ at, tag: m[1].trim(), value })
}
if (!target || (givenSeconds !== null && (!Number.isFinite(givenSeconds) || givenSeconds <= 0)) || (args.includes('--test') && !testName)) {
  console.error(USAGE)
  process.exit(EXIT_USAGE)
}
try {
  if (!statSync(target).isDirectory()) throw new Error()
} catch {
  console.error(`✗ not a project folder: ${target}`)
  process.exit(EXIT_USAGE)
}

async function checkFlow(kit) {
  const { FLOW_FACT_KINDS, summarizeFlowFacts, ignoredEvent, validateTestSpec } = kit
  const loaded = readTestFolder(kit, target)
  if (!loaded.ok) {
    console.error(`✗ project failed to load:\n${loaded.errors.map((e) => `  - ${e}`).join('\n')}`)
    return EXIT_UNRUNNABLE
  }
  // a folder from before a project held one scene splits on read; this runs the project it opens as
  let project = loaded.project
  // the test's timeline, its checks left out; the command line's inputs go on top of it
  let timeline = { inputs: [] }
  if (testName) {
    const { specs, unreadable, ambiguous } = pickFolderTests(loaded, target, testName, validateTestSpec)
    for (const b of unreadable) console.error(b.lines.join('\n'))
    if (specs.length !== 1) {
      console.error(`✗ --test "${testName}": ${specs.length === 0 ? 'no such test (test-project -- <folder> lists them)' : `matches ${specs.length} tests`}${ambiguous.length ? ` (${ambiguous.join(', ')})` : ''}`)
      return EXIT_USAGE
    }
    const { checks: _checks, ...rest } = specs[0].spec
    timeline = rest
    project = specs[0].project
  }
  const seconds = givenSeconds ?? timeline.duration ?? 30
  const allInputs = [...(timeline.inputs ?? []), ...inputs].sort((a, b) => a.at - b.at)
  if (loaded.splitOff?.length) console.error(`note: this folder holds ${loaded.splitOff.length + 1} scenes, from before a project held one; running "${project.name}"`)

  let result
  try {
    const spec = { ...timeline, duration: seconds, inputs: allInputs, checks: [] }
    result = await kit.flowTrial(project, spec)
  } catch (e) {
    console.error(`✗ the project cannot run: ${e instanceof Error ? e.message : String(e)}`)
    return EXIT_UNRUNNABLE
  }
  const facts = [...result.facts].sort((a, b) => a.t - b.t || a.id - b.id)
  // the project's event ignore rules: their facts are counted apart and marked, as the Events dock hides but keeps them
  const ignored = project.scene.ignoredEvents
  const ignoredIds = facts.filter((f) => ignoredEvent(ignored, f)).map((f) => f.id)
  if (json) {
    console.log(JSON.stringify({ project: project.name, ...(testName ? { test: testName } : {}), seconds, inputs: allInputs, summary: summarizeFlowFacts(facts, result.factsOverflow, ignored), facts, ...(ignoredIds.length ? { ignoredIds } : {}), ...(result.factsOverflow > 0 ? { overflow: result.factsOverflow } : {}) }, null, 2))
  } else {
    const shown = (v) => (v !== null && typeof v === 'object' && 'text' in v ? JSON.stringify(v.text) : String(v))
    console.log(`${project.name}: ${seconds} s${testName ? `, the timeline of test ${testName}` : ''}${allInputs.length ? `, inputs ${allInputs.map((i) => `${i.tag}=${shown(i.value)}@${i.at}`).join(' ')}` : ''}`)
    console.log(`flow facts: ${summarizeFlowFacts(facts, result.factsOverflow, ignored)}`)
    for (const kind of FLOW_FACT_KINDS) {
      const of = facts.filter((f) => f.kind === kind)
      if (of.length === 0) continue
      console.log(`\n${kind} (${of.length}):`)
      for (const f of of) console.log(`  t=${f.t.toFixed(3)}s  ${f.message}  [${f.at.join(', ')}]${ignoredEvent(ignored, f) ? '  (ignored)' : ''}`)
    }
  }
  return 0
}

const { kit, close } = await viteKit()
try {
  process.exitCode = await checkFlow(kit)
} finally {
  await close()
}
