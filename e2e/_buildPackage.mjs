// buildPackage for a gate that authors a part: compiles its OIP Script in Node, as the app does, so the page is handed
// a whole package.
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from '../scripts/lib/cliVite.mjs'

/** @param {[manifest: object, script: string][]} parts */
export async function buildPackages(parts) {
  const vite = await createServer({
    configFile: false,
    root: resolve(dirname(fileURLToPath(import.meta.url)), '..'),
    logLevel: 'error',
    appType: 'custom',
    optimizeDeps: { noDiscovery: true },
  })
  try {
    const { buildPackage } = await vite.ssrLoadModule('/src/sim/buildPackage.ts')
    return parts.map(([manifest, script]) => buildPackage(manifest, script))
  } finally {
    await vite.close()
  }
}
