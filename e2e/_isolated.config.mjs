// A gate with its own environment needs its own dependency cache and Vite lock.
// The same gate can reuse that cache across runs.
import config from '../vite.config.ts'

const gate = process.env.OIP_ISOLATED_GATE
if (!gate || !/^[a-zA-Z0-9_-]+$/.test(gate)) throw Error('Expected an isolated gate name')

export default { ...config, cacheDir: 'node_modules/.vite/gates/' + gate }
