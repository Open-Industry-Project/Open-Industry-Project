import { expect, it, vi } from 'vitest'
import { compileScript, scriptCompilerReady } from '../core/parts/oipBackend'
import { EMPTY_OIP_PART } from '../core/parts/oipSource'
import { wasmCompiler } from '../core/parts/oipWasm'
import { SCENE_VERSION } from '../core/types'
import type { RunLog } from './runLog'
import { prepareMessageScripts, prepareReplayScripts } from './scriptCompiler'
import { shippedBehavior } from './shippedParts.node'
import { settleIdlePose } from './idlePose'
import { buildPackage } from './buildPackage'

// Start cold as the browser does. The headless adapter normally preloads the compiler.
vi.mock('../core/parts/oipBackend', () => import('../core/parts/oipRuntime'))
vi.mock('../core/parts/oipWasm', async importOriginal => {
  const backend = await importOriginal<typeof import('../core/parts/oipWasm')>()
  return { wasmCompiler: vi.fn(backend.wasmCompiler) }
})

it('loads once for the first script, even when introduced by a replay edit, and retries a failed load', async () => {
  const log: RunLog = {
    physics: 'rust', scene: { version: SCENE_VERSION, parts: [] }, hz: 60, inputs: [], checks: [], end: 2, finalWorld: 0,
  }
  const js = { type: 'reloadPackage', pkg: { id: 'test.counter', behavior: 'definePart({})' } } as const
  log.inputs.push({ step: 0, input: js })
  expect(prepareMessageScripts({ type: 'start', hz: 60, scene: log.scene })).toBeUndefined()
  expect(prepareMessageScripts({ type: 'setTags', tags: {} })).toBeUndefined()
  expect(prepareMessageScripts(js)).toBeUndefined()
  const blank = buildPackage({
    id: 'user.part-1', name: 'My Part 1',
    geometry: { kind: 'rig', links: [{ name: 'body', shape: { kind: 'frame' }, offset: [0, 0, 0] }], joints: [] },
  }, EMPTY_OIP_PART)
  expect(blank.behavior).toBe(EMPTY_OIP_PART)
  for (const folder of ['box', 'pallet', 'guardRail', 'despawner']) {
    const source = shippedBehavior(folder)
    const builtIn = { ...js, pkg: { id: 'fork.' + folder, behavior: source } }
    log.inputs.push({ step: 0, input: builtIn })
    expect(prepareMessageScripts(builtIn)).toBeUndefined()
    expect(JSON.parse(compileScript(source))).toHaveProperty('params')
    expect(() => compileScript(source + ' ')).toThrow('not loaded')
  }
  expect(prepareReplayScripts(log)).toBeUndefined()
  expect(settleIdlePose(shippedBehavior('stack-light'), { segments: 3, value: 5 })?.lamps)
    .toMatchObject({ seg1: true, seg2: false, seg3: true, seg4: false })
  expect(wasmCompiler).not.toHaveBeenCalled()

  const behavior = 'oip Cycle { output active: bool = "Active"; write active = true; }'
  const edit = { ...js, pkg: { ...js.pkg, behavior } }
  log.inputs.push({ step: 1, input: edit })
  vi.mocked(wasmCompiler).mockRejectedValueOnce(Error('offline'))
  await expect(prepareMessageScripts(edit)).rejects.toThrow('offline')
  expect(scriptCompilerReady()).toBe(false)

  const loading = prepareReplayScripts(log)
  expect(loading).toBeInstanceOf(Promise)
  expect(prepareMessageScripts(edit)).toBe(loading)
  expect(prepareMessageScripts({ type: 'start', scene: log.scene, hz: 60, nativeResume: {
    inputs: log.inputs, end: 2, finalWorld: 0, finalPlc: null, breakpointChanges: [], paused: true, pauseRevision: 0,
  } })).toBe(loading)
  await loading
  expect(JSON.parse(compileScript(behavior))).toMatchObject({ program: { name: 'Cycle' } })
  expect(prepareMessageScripts(edit)).toBeUndefined()
  expect(prepareReplayScripts(log)).toBeUndefined()
  expect(wasmCompiler).toHaveBeenCalledTimes(2)
})

it('compiles the next script after one that stops the module', async () => {
  const compiler = await wasmCompiler()
  const source = new TextEncoder().encode('oip Cycle { output active: bool = "Active"; write active = true; }')
  // No memory holds this many bytes.
  expect(() => compiler.compileScript({ length: 2 ** 31 } as unknown as Uint8Array)).toThrow()
  expect(JSON.parse(compiler.compileScript(source))).toMatchObject({ program: { name: 'Cycle' } })
})
