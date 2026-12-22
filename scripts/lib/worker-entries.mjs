/**
 * Two rules for the chunks of a worker build, checked on every build.
 *
 * No chunk imports a worker's entry file. WebKit 26 (every browser on iOS 26) runs the entry module a second time
 * when a chunk imports it. The second run gets its own module state, and SES throws in it because the realm is
 * already locked down. The bundler puts code that lazy chunks share into the entry by default. With strict entry
 * signatures it moves that code to a chunk of its own.
 *
 * A worker that locks its realm down (src/core/lockdownBoot.ts) does that before any other chunk runs. An entry's
 * imports run before its own body, so the lockdown is a chunk too, and the first one imported.
 */
const LOCKDOWN = /[\\/](?:node_modules[\\/](?:ses|@endo)[\\/]|src[\\/]core[\\/](?:lockdownBoot|realmLockdown)\.ts)/
const isBoot = (id) => /[\\/]src[\\/]core[\\/]lockdownBoot\.ts$/.test(id)

/** the files a chunk's static imports run, in order, ending with the chunk itself */
function runOrder(bundle, file, seen = new Set()) {
  if (seen.has(file)) return []
  seen.add(file)
  const chunk = bundle[file]
  if (chunk?.type !== 'chunk') return []
  return [...chunk.imports.flatMap((f) => runOrder(bundle, f, seen)), file]
}

export function workerEntries() {
  return {
    name: 'oip-worker-entries',
    // Vite sets this to false for workers and has no config for it.
    options: (options) => ({ ...options, preserveEntrySignatures: 'strict' }),
    outputOptions: (options) => ({
      ...options,
      codeSplitting: { groups: [{ name: 'lockdown', test: LOCKDOWN }] },
    }),
    generateBundle(_, bundle) {
      for (const chunk of Object.values(bundle)) {
        if (chunk.type !== 'chunk') continue
        for (const file of [...chunk.imports, ...chunk.dynamicImports]) {
          const target = bundle[file]
          if (target?.type === 'chunk' && target.isEntry)
            this.error(`${chunk.fileName} imports the worker entry ${file}, which WebKit 26 would run twice`)
        }
        if (!chunk.isEntry) continue
        const order = runOrder(bundle, chunk.fileName)
        const at = order.findIndex((file) => bundle[file].moduleIds.some(isBoot))
        const early = order.slice(0, Math.max(at, 0)).filter((file) => bundle[file].moduleIds.some((id) => !id.includes('rolldown/runtime')))
        if (early.length) this.error(`${chunk.fileName} runs ${early.join(', ')} before the realm is locked down`)
      }
    },
  }
}
