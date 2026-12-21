// Headless LAYOUT check: does every part that seats onto something sit on something, and does any stand in a
// building column?
//
//   npm run check-layout -- <project-folder | project.oip | project.json | scene.json> [--strict] [--graph] [--json]
//
// The check itself is src/core/checkLayout.ts (its header says why it reports DISCONNECTION, not collision); this is
// its CLI. Errors fail the run (exit 1). Warnings are reported and do not, unless --strict: a conveyor end placed
// against a spur's side (a spur takes end joins only, so its guard stays closed there), a conveyor end a little
// short of mating another's (a gap, a height step, a few degrees: where the snap would seat it is not where it
// stands), a tilted conveyor (its joins, guards and flow are worked out level), a part's fixed solid standing in another
// part's conveying lane (cargo runs into it), a robot's arm passing through another part's solids where its taught motion
// takes it (src/core/robot/robotClearance.ts), and a box feed dropping onto
// a belt the program starts and stops without being held with that belt (boxes stack on the stopped belt). The feed
// check needs to know which tags are DRIVEN, so the project's ST program is compiled here the way
// check-wiring does; a program that does not compile leaves it unchecked, and says so. Exit 2 = usage/IO error.
//
// It also fails on a part whose product param (a spawner's Product) names something that is not a cargo part of the
// project (src/core/parts/productCheck.ts): the run would make nothing there and report nothing.
//
// --graph also prints the line as a graph (src/core/flow/lineGraph.ts): which conveying part hands cargo to which, by
// what kind of join, with each feed and each sink on the part it serves, and the parts nothing feeds or that feed nothing. --json always carries it, as `graph`.

import { statSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from './lib/cliVite.mjs'
import { lockDownForParts } from './lib/cliLockdown.mjs'
import { declareBuiltIns } from './lib/builtIns.mjs'
import { readProjectForCheck } from './lib/projectFolderFiles.mjs'
import { cliArgs } from './lib/cliArgs.mjs'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const usage = 'usage: npm run check-layout -- <project-folder | project.oip | project.json | scene.json> [--strict] [--graph] [--json]'
const argv = cliArgs({ flags: ['--json', '--strict', '--graph'] }, usage)
const asJson = argv.includes('--json')
const strict = argv.includes('--strict')
const showGraph = argv.includes('--graph')
const target = argv.find((a) => !a.startsWith('--'))
if (!target) {
  console.error(usage)
  process.exit(2)
}
let stats
try {
  stats = statSync(target)
} catch {
  console.error(`✗ no such file or folder: ${target}`)
  process.exit(2)
}

const vite = await createServer({
  configFile: false,
  root: repo,
  logLevel: 'error',
  appType: 'custom',
  optimizeDeps: { noDiscovery: true },
})
await lockDownForParts(vite)

try {
  // the app's built-in parts: a format-3 project names them by id and keeps no copy (scripts/lib/builtIns.mjs)
  await declareBuiltIns(vite)
  const { registerPackage } = await vite.ssrLoadModule('/src/core/parts/partRegistry.ts')
  const { checkLayout, exerciseProgram, formatLayoutFinding } = await vite.ssrLoadModule('/src/core/checkLayout.ts')
  const { lineGraph, formatLineGraph } = await vite.ssrLoadModule('/src/core/flow/lineGraph.ts')
  const { productFindings } = await vite.ssrLoadModule('/src/core/parts/productCheck.ts')
  const { checkWiring, wiredBindings } = await vite.ssrLoadModule('/src/plc/wiring.ts')
  const { LocalPlcLink } = await vite.ssrLoadModule('/src/plc/link/plcLink.ts')
  const { controllerFor, controllerRuns, runnableSource } = await vite.ssrLoadModule('/src/plc/controller.ts')
  const { bindMachines, lineSurface } = await vite.ssrLoadModule('/src/plc/machineControllers.ts')
  const { isKnownDialect } = await vite.ssrLoadModule('/src/core/dialect.ts')

  // The tags something drives (the program's outputs, a part's `out` tag), as check-wiring reads them: what the box
  // feed check needs to tell a belt the program stops from one that runs on its own. Null when it cannot be known.
  const drivenTagsOf = (entry) => {
    const parts = entry.scene.parts ?? []
    let link
    let programs = []
    if (entry.stProgram || entry.controller?.devices?.length) {
      if (entry.stDialect !== undefined && !isKnownDialect(entry.stDialect)) return { tags: null, note: 'program in an unknown dialect: box feeds not checked' }
      try {
        const scanMs = entry.stScanMs ?? 100
        if (entry.controller?.devices?.length) {
          const [main] = controllerRuns(entry.stProgram, entry.controller, scanMs, { defaultName: entry.scene.plcs?.[0]?.name, simulated: [] })
          const { bound, runs } = bindMachines(main, entry.controller, parts)
          link = lineSurface(bound)
          programs = bound.map((plc, i) => ({ plc, period: runs[i].periodSec ?? scanMs / 1000 }))
        } else {
          link = new LocalPlcLink(runnableSource(entry.stProgram, controllerFor(entry.stProgram, entry.controller, scanMs)))
          link = link.withBindings(wiredBindings(parts, link, entry.controller?.links))
          programs = [{ plc: link, period: scanMs / 1000 }]
        }
      } catch {
        return { tags: null, note: 'ST program did not compile (run check-st): box feeds not checked' }
      }
    }
    const report = checkWiring(parts, link, entry.controller?.devices?.map(d => d.name))
    return { tags: new Set(report.tags.filter((t) => t.programWrites || t.writers.length > 0).map((t) => t.name)), note: null, programs }
  }

  const result = await readProjectForCheck(vite, target, stats.isDirectory())
  if (!result.ok) {
    console.error(`✗ ${target} does not load - run validate-project for the details\n  ${result.errors.join('\n  ')}`)
    process.exit(1)
  }
  const project = result.project
  const entries = [project, ...(result.splitOff ?? [])]

  for (const p of project.packages ?? []) registerPackage(p, true)

  // per project (and, for a document from before a project held one scene, the projects its other scenes become):
  // register its own placement snapshots first - both the footprint and the snap
  // declaration are resolved through the registry, so an unregistered package measures as nothing
  // and its parts drop silently out of the check rather than being reported as unseated
  const scenes = []
  for (const entry of entries) {
    for (const p of entry.scene.packages ?? []) registerPackage(p)
    const parts = entry.scene.parts ?? []
    const driven = drivenTagsOf(entry)
    let feedRunsWithoutBelt
    if (driven.programs?.length) {
      // A single-program probe can compare only outputs on the same PLC.
      feedRunsWithoutBelt = (a, b) => {
        const owner = driven.programs.find(({ plc }) => plc.outputs.includes(a) && plc.outputs.includes(b))
        if (!owner) return undefined
        try {
          owner.probe ??= exerciseProgram(owner.plc, owner.period, driven.tags)
        } catch {
          return undefined
        }
        return owner.probe(a, b)
      }
    }
    const findings = checkLayout(parts, driven.tags ? { drivenTags: driven.tags, feedRunsWithoutBelt } : {})
    // a spawner or a magazine whose product is not a cargo part of the project makes nothing in a run, and says nothing
    for (const f of productFindings(parts)) {
      const part = parts.find((p) => p.id === f.partId)
      findings.push({ partId: f.partId, ...(f.partName ? { partName: f.partName } : {}), packageId: part.packageId, kind: 'product', severity: 'error', detail: `${f.key}: ${f.why}` })
    }
    scenes.push({ project: entry.name, parts: parts.length, findings, graph: lineGraph(parts), ...(driven.note ? { note: driven.note } : {}) })
  }

  const all = scenes.flatMap((s) => s.findings)
  const errors = all.filter((f) => f.severity === 'error').length
  const warnings = all.length - errors

  if (asJson) {
    console.log(JSON.stringify({ ok: errors === 0 && (!strict || warnings === 0), errors, warnings, projects: scenes }, null, 2))
  } else {
    for (const s of scenes) {
      console.log(`\nproject "${s.project}" - ${s.parts} part(s)`)
      if (s.note) console.log(`  note: ${s.note}`)
      if (showGraph) for (const line of formatLineGraph(s.graph)) console.log(`  ${line}`)
      for (const f of s.findings) console.log(`  ${f.severity === 'error' ? '✗' : '!'} ${formatLayoutFinding(f)}`)
      if (s.findings.length === 0) console.log('  ✓ every part that needs a host has one, none stands in a building column or another conveyor\'s lane, no conveyor end stands just short of another, and no box feed drops loose onto a belt the program stops')
    }
    // Printed because a pass here is easy to over-read: this check answers one question, and a scene
    // can still be wrong in ways nothing checks (see docs: geometry is barely graded).
    console.log(`\n${errors} error(s), ${warnings} warning(s). This checks SEATING, building COLUMNS, solids in a conveyor's LANE, conveyor ends against a spur's side or just short of another end, robot arms against the parts around them, and box feeds onto driven belts only - it does not judge spacing, orientation or flow.`)
  }
  process.exitCode = errors > 0 || (strict && warnings > 0) ? 1 : 0
} finally {
  await vite.close()
}
