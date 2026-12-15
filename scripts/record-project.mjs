// Capture a saved project without opening the editor. Replay includes the project and PLC source.
import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import initJolt from 'jolt-physics/wasm'
import { declareBuiltIns } from './lib/builtIns.mjs'
import { lockDownForParts } from './lib/cliLockdown.mjs'
import { createServer } from './lib/cliVite.mjs'

const args = process.argv.slice(2)
const replay = args.includes('--replay')
const [target, output, duration = '10', ...extra] = args.filter(a => a !== '--replay')
const seconds = Number(duration)
if (!target || !output?.endsWith('.oiprec') || extra.length || !(seconds > 0 && seconds <= 600)) {
  console.error('usage: npm run record-project -- <project> <output.oiprec> [seconds: 0..600] [--replay]')
  process.exit(2)
}

const vite = await createServer({ logLevel: 'error' })
try {
  await lockDownForParts(vite)
  const { packages } = await declareBuiltIns(vite)
  const { loadProject } = await vite.ssrLoadModule('/scripts/bench-sim/loadProject.ts')
  const { projectEngine } = await vite.ssrLoadModule('/scripts/bench-sim/projectEngine.ts')
  const { EngineRecording } = await vite.ssrLoadModule('/src/sim/engineRecording.ts')
  const project = await loadProject(resolve(target), packages)
  const engine = projectEngine(await initJolt(), project, { replay })
  try {
    const recording = new EngineRecording(engine)
    const hz = engine.world.hz
    const steps = Math.ceil(seconds * hz)
    const every = Math.max(1, Math.round(hz / 20))
    for (let i = 1; i <= steps; i++) {
      engine.step()
      if (i === 1 || i % every === 0 || i === steps) recording.sample()
    }
    if (engine.cutoff) throw new Error('Input capture stopped: ' + engine.cutoff.reason)
    const build = JSON.parse(vite.config.define.__BUILD_ID__)
    const bytes = Buffer.concat(recording.file(build, replay))
    if (bytes.length > 128 * 1024 * 1024) throw new Error('Recording exceeds 128 MiB')
    writeFileSync(output, bytes, { flag: 'wx' })
    const { count, start, end } = recording.history
    console.log(JSON.stringify({ output, steps, hz, frames: count, start, end, replay, bytes: bytes.length }))
  } finally {
    engine.dispose()
  }
} finally {
  await vite.close()
}
