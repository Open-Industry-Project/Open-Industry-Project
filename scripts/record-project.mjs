// Capture a saved project without opening the editor. Replay includes the project and PLC source.
import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { declareBuiltIns } from './lib/builtIns.mjs'
import { lockDownForParts } from './lib/cliLockdown.mjs'
import { buildId } from './lib/build-id.mjs'
import { createServer } from './lib/cliVite.mjs'
import { RECORDING_BYTES } from './lib/recordingFile.mjs'

const usage = 'usage: npm run record-project -- <project> <output.oiprec> [seconds: 0..600] [--replay]'
let args
try {
  args = parseArgs({ allowPositionals: true, options: {
    replay: { type: 'boolean', default: false },
  } })
} catch (error) {
  console.error(error.message, usage)
  process.exit(2)
}
const { replay } = args.values
const [target, output, duration = '10', ...extra] = args.positionals
const seconds = Number(duration)
if (!target || !output?.endsWith('.oiprec') || extra.length || !(seconds > 0 && seconds <= 600)) {
  console.error(usage)
  process.exit(2)
}

const vite = await createServer({ logLevel: 'error' })
try {
  await lockDownForParts(vite)
  const { packages } = await declareBuiltIns(vite)
  const { loadProject } = await vite.ssrLoadModule('/scripts/bench-sim/loadProject.ts')
  const { recordProject } = await vite.ssrLoadModule('/src/sim/projectRecording.ts')
  const project = await loadProject(resolve(target), packages)
  const { backend, steps, hz, history, packets } = await recordProject(project, seconds, buildId(), replay)
  const size = packets.reduce((n, packet) => n + packet.length, 0)
  if (size > RECORDING_BYTES) throw new Error('Recording exceeds 128 MiB')
  writeFileSync(output, Buffer.concat(packets, size), { flag: 'wx' })
  const { count, start, end } = history
  console.log(JSON.stringify({ output, backend, steps, hz, frames: count, start, end, replay, bytes: size }))
} finally {
  await vite.close()
}
