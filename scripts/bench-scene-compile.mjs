// CPU work shared by the native and browser scene compilers. Identity and
// packet checks stay outside the timer. Run with node --expose-gc.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { parseArgs } from 'node:util'
import { referenceLine } from '../e2e/_reference.mjs'
import { createServer } from './lib/cliVite.mjs'
import { lockDownForParts } from './lib/cliLockdown.mjs'
import { declareBuiltIns } from './lib/builtIns.mjs'

const { values: options, positionals } = parseArgs({
  allowPositionals: true,
  options: { compare: { type: 'boolean' }, browser: { type: 'boolean' } },
})
const stations = Number(positionals[0] ?? 500)
const repeat = Number(positionals[1] ?? 5)
assert.ok([stations, repeat].every(n => Number.isSafeInteger(n) && n > 0))
const collect = globalThis.gc
const vite = await createServer()
try {
  await lockDownForParts(vite)
  const { failures } = await declareBuiltIns(vite)
  assert.deepEqual(failures, [])
  const { getPackage } = await vite.ssrLoadModule('/src/core/parts/partRegistry.ts')
  const { emptyScene } = await vite.ssrLoadModule('/src/core/scene/scene.ts')
  const { testFactory } = await vite.ssrLoadModule('/src/render/scene/fixture.ts')
  let expected
  const samples = []
  function sample(isolated) {
    const { parts } = referenceLine({ stations }, getPackage)
    const scene = { ...emptyScene(), parts }
    const { table, factory, dispose } = testFactory()
    if (!options.browser) table.enableDragPoses()
    if (isolated) {
      // Give every placement a cold template cache while keeping mesh
      // deduplication, materials and the instance table shared.
      const { templates } = factory
      const get = templates.get.bind(templates)
      templates.get = (part, pkg, ...args) => {
        templates.forget(pkg)
        return get(part, pkg, ...args)
      }
    }
    table.releaseUnused()
    collect?.()
    let packet
    const heap = process.memoryUsage().heapUsed
    const startCpu = process.threadCpuUsage()
    const start = performance.now()
    factory.sync(scene, true)
    const built = performance.now()
    table.flush({
      geometry(bytes, clear) {
        assert.ok(clear && !packet)
        packet = bytes
      },
      rollers() {},
    })
    const end = performance.now()
    const cpu = process.threadCpuUsage(startCpu)
    collect?.()
    const retainedMiB = collect && (process.memoryUsage().heapUsed - heap) / 2 ** 20
    assert.equal(factory.pending, 0)
    assert.equal(factory.machines.size, parts.length)
    const audit = factory.audit()
    assert.ok(audit.ok, audit.reason)
    const drawings = new Set(Array.from(factory.machines.values(), m => m.template.drawing).filter(Boolean)).size
    const summary = { parts: parts.length, ...table.stats, bytes: packet.length, sha256: createHash('sha256').update(packet).digest('hex') }
    expected ??= summary
    assert.deepEqual(summary, expected)
    dispose()
    return { isolated, drawings, retainedMiB, cpuMs: (cpu.user + cpu.system) / 1e3,
      buildMs: built - start, packMs: end - built, totalMs: end - start }
  }
  for (let i = 0; i <= repeat; i++) {
    const order = options.compare ? (i % 2 ? [true, false] : [false, true]) : [false]
    for (const isolated of order) {
      const result = sample(isolated)
      if (i) samples.push(result)
    }
  }
  console.log(JSON.stringify({ ...expected, nativeRows: !options.browser, samples }, null, 2))
} finally {
  await vite.close()
}
