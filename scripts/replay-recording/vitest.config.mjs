// replay-recording's vitest config (scripts/replay-recording.mjs): the one spec in this folder, LOCKED DOWN as the unit
// project and the sim worker are (src/core/lockdown.testSetup.ts), since a saved run carries part code.
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '..', '..')

export default {
  root: repo,
  test: {
    include: ['scripts/replay-recording/*.replay-recording.test.ts'],
    environment: 'node',
    testTimeout: 60 * 60 * 1000,
    setupFiles: [resolve(repo, 'src/core/lockdown.testSetup.ts')],
  },
}
