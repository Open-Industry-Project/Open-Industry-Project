// Keep the part loader's lockdown in its own process, separate from Chromium.
import { createServer } from './cliVite.mjs'
import { lockDownForParts } from './cliLockdown.mjs'
import { declareBuiltIns } from './builtIns.mjs'
import { loadProject } from './projectLibrary.mjs'

const vite = await createServer({ configFile:false, logLevel:'error', appType:'custom', optimizeDeps:{noDiscovery:true} })
try {
  await lockDownForParts(vite)
  await declareBuiltIns(vite)
  const result = await loadProject(vite, process.argv[2])
  if (result.errors) throw Error(result.errors.join('\n'))
  if (!result.project.scene.parts.length) throw Error('The project has no parts')
  process.stdout.write(JSON.stringify(result.project))
} finally {
  await vite.close()
}
