// Run the editor's port and connection commands against an in-memory copy of a project.
// Only --write persists the previewed controller and poses.
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { splitEqualsArgs } from './lib/cliArgs.mjs'
import { lockDownForParts } from './lib/cliLockdown.mjs'
import { createServer } from './lib/cliVite.mjs'
import { openProgramProject } from './lib/projectProgramEdit.mjs'

const usage = (why) => {
  if (why) console.error(why)
  console.error('usage: npm run machine-ports -- <project-folder> [--connect <request.json> | --disconnect <id> | --port <port-edit.json> | --plc <assignment.json> | --link <link.json> | --parameter <parameter.json> | --configure <values.json>] [--write]')
  process.exit(why ? 2 : 0)
}
const argv = splitEqualsArgs()
let folder, action, value
let write = false
for (let i = 0; i < argv.length; i++) {
  const arg = argv[i]
  if (arg === '--help' || arg === '-h') usage()
  else if (arg === '--write') write = true
  else if (['--connect', '--disconnect', '--port', '--plc', '--link', '--parameter', '--configure'].includes(arg)) {
    if (action) usage('Choose one edit at a time.')
    action = arg
    value = argv[++i]
    if (!value || value.startsWith('--')) usage(`${arg} needs a value.`)
  } else if (arg.startsWith('--') || folder) usage(`Unexpected argument ${arg}.`)
  else folder = arg
}
if (!folder) usage('Give a project folder.')
if (write && !action) usage('--write needs an edit.')

const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
let request
if (action && action !== '--disconnect') {
  try {
    request = JSON.parse(readFileSync(value, 'utf8').replace(/^\uFEFF/, ''))
  } catch (e) { usage(`Cannot read ${value}: ${e.message}`) }
  if (!object(request)) usage(`${value} must contain a JSON object.`)
  if (action === '--link' && ('remove' in request
    ? typeof request.remove !== 'string' || 'from' in request || 'to' in request
    : typeof request.from !== 'string' || typeof request.to !== 'string')) {
    usage('Give {from, to} or {remove: inputName} for --link.')
  }
  if (action === '--configure' && (typeof request.root !== 'string' || !object(request.values) || !Object.keys(request.values).length)) {
    usage('Give {root, values} for --configure.')
  }
  if (action === '--parameter' && (typeof request.root !== 'string' || ('remove' in request
    ? typeof request.remove !== 'string' || 'parameter' in request || 'previousName' in request
    : !object(request.parameter) || !Array.isArray(request.parameter.targets) ||
      !request.parameter.targets.every(t => object(t) && (t.kind !== 'plc' || typeof t.variable === 'string')) ||
      (request.previousName !== undefined && typeof request.previousName !== 'string')))) {
    usage('Give {root, parameter, previousName?} or {root, remove} for --parameter.')
  }
  if (action === '--plc' && (typeof request.root !== 'string' || typeof request.name !== 'string' ||
      (request.local !== undefined && typeof request.local !== 'string'))) {
    usage('Give {root, name, local?} for --plc. Use $project for the project PLC.')
  }
  if (action === '--port') {
    const remove = request.remove !== undefined
    if (!request.root || (remove ? typeof request.remove !== 'string' || 'port' in request || 'previousName' in request : !object(request.port))) {
      usage('Give {root, port, previousName?} or {root, remove} for --port.')
    }
  }
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const vite = await createServer({ root, logLevel: 'error' })
await lockDownForParts(vite)
try {
  const { project, write: save } = await openProgramProject(vite, folder)
  const { EditorStore } = await vite.ssrLoadModule('/src/editor/store/store.ts')
  const { inspectMachines, saveMachinePort, removeMachinePort, connectMachines, disconnectMachines } =
    await vite.ssrLoadModule('/src/editor/program/machineInterfaces.ts')
  const store = new EditorStore()
  // The store writes back to its held project. Keep the original for the folder diff.
  store.loadProject({ ...project })
  const before = store.getState()
  let checked
  if (action === '--connect') await connectMachines(store, request)
  if (action === '--disconnect') disconnectMachines(store, value)
  if (action === '--link') {
    const { connectPorts } = await vite.ssrLoadModule('/src/editor/program/machines.ts')
    const links = before.controller?.links ?? []
    if ('remove' in request) {
      const link = links.find(l => !l.connection && l.to === request.remove)
      if (!link) throw new Error(`No direct PLC link drives "${request.remove}".`)
      await connectPorts(store, links.filter(l => l !== link))
    } else await connectPorts(store, [...links, { from: request.from, to: request.to }])
  }
  if (action === '--parameter' || action === '--configure') {
    const { saveMachineParameter, removeMachineParameter, configureMachine } = await vite.ssrLoadModule('/src/editor/program/machineParameters.ts')
    if (action === '--configure') await configureMachine(store, request.root, request.values)
    else if ('remove' in request) removeMachineParameter(store, request.root, request.remove)
    else await saveMachineParameter(store, request.root, request.parameter, request.previousName)
  }
  if (action === '--plc') {
    const { setMachinePlc } = await vite.ssrLoadModule('/src/editor/program/machines.ts')
    const { PROJECT_PLC } = await vite.ssrLoadModule('/src/core/machinePlc.ts')
    checked = await setMachinePlc(store, request.root, request.name === PROJECT_PLC ? null : request.name, undefined, request.local)
  }
  if (action === '--port') {
    if ('remove' in request) removeMachinePort(store, request.root, request.remove)
    else await saveMachinePort(store, request.root, request.port, request.previousName)
  }
  const state = store.getState()
  const report = await inspectMachines(state, undefined, checked)
  const scene = state.scene.parts === before.scene.parts ? project.scene : { ...project.scene, parts: state.scene.parts }
  const source = state.stProgram === before.stProgram ? {} : { stProgram: state.stProgram }
  const written = write ? save({ ...project, scene, ...source, controller: state.controller }) : []
  console.log(JSON.stringify({ ...report, preview: !!action && !write, written }, null, 2))
  if (report.issues.length) process.exitCode = 1
} catch (e) {
  console.log(JSON.stringify({ issues: e.message.split('\n'), written: [] }, null, 2))
  process.exitCode = e.exit ?? (e.code ? 2 : 1)
} finally {
  await vite.close()
}
