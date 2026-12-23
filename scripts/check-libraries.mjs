// Check that this build can read and trust the part libraries the project publishes (docs/part-libraries.md, "Signing").
//
//   node scripts/check-libraries.mjs                fetch the official libraries' indexes (editor/parts/partLibraryUrls.ts
//                                                   OFFICIAL_PART_LIBRARIES), validate them and check their signatures
//   node scripts/check-libraries.mjs --index <url>  the same for one index (a library under test)
//
// OIP_TRUST_TEST_KEY=1 also trusts the gates' key (e2e/_library-test-key.mjs), for an index signed with it.
//
// It downloads no part: a published first-party version is in test-corpus/, which the unit tests run.
// Exit 0 = every index is valid and its signature verifies (an unsigned index passes), 1 = one is not, or is unreadable.
/* global process, console, fetch */

import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from './lib/cliVite.mjs'
import { splitEqualsArgs } from './lib/cliArgs.mjs'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const argv = splitEqualsArgs()
const only = argv.includes('--index') ? argv[argv.indexOf('--index') + 1] : undefined

const vite = await createServer({
  configFile: false,
  root: repo,
  logLevel: 'error',
  appType: 'custom',
  optimizeDeps: { noDiscovery: true },
})
let failed = 0
try {
  const { validateLibraryIndex } = await vite.ssrLoadModule('/src/core/parts/partLibrary.ts')
  const { checkLibrarySignature } = await vite.ssrLoadModule('/src/core/librarySignature.ts')
  const { OFFICIAL_PART_LIBRARIES } = await vite.ssrLoadModule('/src/editor/parts/partLibraryUrls.ts')
  const { LIBRARY_SIGNING_KEYS } = await vite.ssrLoadModule('/src/core/librarySigningKeys.ts')
  const keys = [...LIBRARY_SIGNING_KEYS]
  if (process.env.OIP_TRUST_TEST_KEY === '1') keys.push((await import('../e2e/_library-test-key.mjs')).TEST_LIBRARY_KEY)
  for (const url of only ? [only] : OFFICIAL_PART_LIBRARIES) {
    const res = await fetch(url, { cache: 'no-store' })
    if (!res.ok) {
      console.error(`✗ ${url}: answered ${res.status}`)
      failed++
      continue
    }
    const raw = await res.json()
    const checked = validateLibraryIndex(raw)
    if ('problems' in checked) {
      console.error(`✗ ${url}: ${checked.problems.join('; ')}`)
      failed++
      continue
    }
    const signature = await checkLibrarySignature(raw, keys)
    if (signature === 'invalid' || signature === 'unknownKey') {
      // an unknown key here means this build lacks a key the project signs with (src/core/librarySigningKeys.ts)
      console.error(`✗ ${url}: ${signature === 'unknownKey' ? 'it is signed with a key this build does not have' : 'its signature does not verify against the keys this build trusts'}`)
      failed++
      continue
    }
    console.log(`  ${checked.index.id}: ${checked.index.parts.length} part(s), ${signature}`)
  }
} finally {
  await vite.close()
}
// not process.exit: on Windows it aborts while fetch still holds an open connection
process.exitCode = failed > 0 ? 1 : 0
