import { parentPort } from 'node:worker_threads'
import { fileURLToPath } from 'node:url'
import { declareBuiltIns } from './builtIns.mjs'
import { lockDownForParts } from './cliLockdown.mjs'
import { createServer } from './cliVite.mjs'

const vite = await createServer({
  configFile: false, root: fileURLToPath(new URL('../../', import.meta.url)),
  logLevel: 'error', appType: 'custom', optimizeDeps: { noDiscovery: true },
})
await lockDownForParts(vite)
const [{ packages }, { loadProjectData }, { runExperiments }, { PlanCache }] = await Promise.all([
  declareBuiltIns(vite),
  vite.ssrLoadModule('/scripts/bench-sim/loadProject.ts'),
  vite.ssrLoadModule('/src/sim/experiments.ts'),
  vite.ssrLoadModule('/src/sim/apiPlans.ts'),
])
const resources = new PlanCache()
let project
parentPort.on('message', async request => {
  if (!request) {
    await vite.close()
    parentPort.close()
    return
  }
  try {
    if (request.data) project = await loadProjectData(request.data, packages)
    else if (request.project) project = request.project
    if (project.packages) Object.freeze(project.packages)
    const results = await runExperiments({ ...request, project, jobs: 1 }, resources)
    resources.trim()
    parentPort.postMessage({ results })
  } catch (error) {
    parentPort.postMessage({ error: error.message })
  }
})
