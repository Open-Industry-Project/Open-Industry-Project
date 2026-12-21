import { readFileSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { declareBuiltIns } from './builtIns.mjs'
import { lockDownForParts } from './cliLockdown.mjs'
import { createServer } from './cliVite.mjs'
import { readProjectFolder } from './projectFolderFiles.mjs'
import { experimentPool } from './projectSweep.mjs'

/** Node adapter for repository tools. One locked realm and worker pool for
 * every project opened through the returned API. */
export async function openCore() {
  const vite = await createServer({
    configFile: false, root: fileURLToPath(new URL('../../', import.meta.url)),
    logLevel: 'error', appType: 'custom', optimizeDeps: { noDiscovery: true },
  })
  const pool = experimentPool()
  try {
    await lockDownForParts(vite)
    const { failures } = await declareBuiltIns(vite)
    if (failures.length) throw Error('Failed to load built-ins: ' + JSON.stringify(failures))
    const { createCore } = await vite.ssrLoadModule('/src/sim/coreApi.ts')
    const api = await createCore({ parallel: pool })
    return {
      ...api,
      openPath(path) {
        return api.openFiles(statSync(path).isDirectory() ? readProjectFolder(path) : readFileSync(path))
      },
      async dispose() {
        try { await api.dispose() }
        finally { await Promise.all([pool.close(), vite.close()]) }
      },
    }
  } catch (error) {
    await vite.close()
    throw error
  }
}
