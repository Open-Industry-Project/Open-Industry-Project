// Run npm run profile:plc-scan. Set PROF to a file path to save a CPU profile.
import { writeFileSync } from 'node:fs'
import { Session } from 'node:inspector/promises'
import { it } from 'vitest'
import { watchKeyCount } from '../../src/core/watchTable'
import { DEMO_CONTROLLER, DEMO_PROGRAM } from '../../src/editor/demo/demoScenes'
import { runnableSource } from '../../src/plc/controller'
import { LocalPlcLink } from '../../src/plc/link/plcLink'
import { SimController } from '../../src/plc/simController'

it('profiles the demo PLC scan and Watch reads', async () => {
  const src = runnableSource(DEMO_PROGRAM, DEMO_CONTROLLER)
  const link = new LocalPlcLink(src)
  const ctl = new SimController(link)
  const scan = () => (ctl.tasks.length ? ctl.tickTask(0, 0.01) : ctl.tick(0.01))
  for (let i = 0; i < 3000; i++) scan()
  const N = 20000
  let t = performance.now()
  for (let i = 0; i < N; i++) scan()
  const scanUs = ((performance.now() - t) * 1000) / N
  t = performance.now()
  let n = 0
  for (let i = 0; i < 2000; i++) n += watchKeyCount(ctl.watch)
  const watchUs = ((performance.now() - t) * 1000) / 2000
  if (process.env.PROF) {
    const ses = new Session()
    ses.connect()
    await ses.post('Profiler.enable')
    await ses.post('Profiler.setSamplingInterval', { interval: 50 })
    await ses.post('Profiler.start')
    for (let i = 0; i < N; i++) scan()
    for (let i = 0; i < 4000; i++) void ctl.watch
    const { profile } = await ses.post('Profiler.stop')
    ses.disconnect()
    writeFileSync(process.env.PROF, JSON.stringify(profile))
  }
  console.log(`scan ${scanUs.toFixed(1)} us  watch ${watchUs.toFixed(1)} us (${n / 2000} entries)  outputs ${Object.keys(ctl.processImage.outputs).length}`)
}, 120000)
