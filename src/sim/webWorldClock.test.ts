import { afterEach, expect, it, vi } from 'vitest'
import { sceneToProject, serializeProject } from '../core/project/project'
import { encodeWorldCommand } from '../core/replayState'
import { emptyScene } from '../core/scene/scene'
import { nativeScene } from './nativeScene'
import { readWorldPacket } from './nativeWorldFrame'
import { webWorld, worldCatalog } from './webWorld'
import { openWorld } from './worldModule'

function start(hz: number, scale: number) {
  const commands = scale === 1 ? [] : [{ type: 'setTimeScale', scale }]
  return { type: 'compile', scene: nativeScene(emptyScene()), hz, commands }
}

async function clock(hz: number, scale: number, origin = 0) {
  let now = origin
  const frames: number[] = []
  const world = await openWorld(bytes => {
    const { message } = readWorldPacket(bytes)
    if (message.type === 'frame') frames.push(message.stepStats.steps)
    else if (message.type !== 'ready' && message.type !== 'stepped') throw Error(JSON.stringify(message))
  }, () => now)
  world.catalog(await worldCatalog())
  world.send(start(hz, scale))
  function at(ms: number) {
    now = origin + ms
    return world.pump()
  }
  return { frames, send: world.send, refresh: world.refresh, at }
}

it.each([[60, 1], [120, 0.5]])('publishes consecutive poses through timer jitter at %i Hz and %f speed', async (hz, scale) => {
  const run = await clock(hz, scale)
  // Each wake owes one step. The spacing on alternate wakes is below 16 ms.
  for (let i = 1; i <= 60; i++) run.at(i * 1000 / 60 + 0.1 + i % 2)
  expect(run.frames).toEqual(Array.from({ length: 60 }, (_, i) => i + 1))
})

it('keeps fast runs bounded, resumes one pose per step and publishes a late batch once', async () => {
  const run = await clock(60, 2)
  for (const ms of [9, 17, 26, 34]) run.at(ms)
  expect(run.frames).toEqual([1, 3])
  run.send({ type: 'setTimeScale', scale: 1 })
  for (const ms of [52, 67, 101]) run.at(ms)
  expect(run.frames).toEqual([1, 3, 5, 6, 8])
  run.send({ type: 'setPaused', paused: true })
  run.at(102)
  run.at(502)
  run.send({ type: 'step', steps: 2, seq: 1 })
  run.at(503)
  expect(run.frames).toEqual([1, 3, 5, 6, 8, 8, 10])
})

it('adjusts only the wake for a fresh matching display in the worker clock', async () => {
  const origin = 5123
  const period = 1000 / 60
  const run = await clock(120, 0.5, origin)
  expect(run.at(0)).toBeCloseTo(period)
  expect(run.refresh(origin, 1000 / 144, true)).toBe(false)
  expect(run.at(0)).toBeCloseTo(period)
  expect(run.refresh(origin - 2500, period, true)).toBe(false)
  expect(run.at(0)).toBeCloseTo(period)
  expect(run.refresh(origin, period)).toBe(false)
  expect(run.at(0)).toBeCloseTo(period * 4 / 3)
  expect(run.frames).toEqual([])
  expect(run.at(17)).toBeCloseTo(period * 7 / 3 - 17)
  expect(run.frames).toEqual([1])
  run.send({ type: 'setPaused', paused: true })
  expect(run.at(18)).toBe(500)
  expect(run.refresh(origin + 18, period, true)).toBe(false)
})

it.each([false, true])('wakes for an earlier PLC trace with a matching display (coarse timers %s)', async coarse => {
  let now = 0
  const replies: unknown[] = []
  const world = await openWorld(bytes => replies.push(readWorldPacket(bytes).message), () => now)
  world.catalog(await worldCatalog())
  const project = sceneToProject(emptyScene(), 'VAR Count : INT; END_VAR Count := Count + 1;')
  world.project(new TextEncoder().encode(serializeProject({ ...project, simHz: 60 })))
  world.send({ type: 'startProject' })
  world.send({ type: 'traceTags', names: ['Count'], seconds: 0.01, seq: 42 })
  expect(world.refresh(now, 1000 / 60, coarse)).toBe(coarse)
  expect(world.pump()).toBeCloseTo(10)
  now = 10
  expect(world.pump()).toBeCloseTo(1000 / 60 * 4 / 3 - 10)
  expect(replies.at(-1)).toMatchObject({ type: 'traced', seq: 42 })
})

afterEach(() => { vi.unstubAllGlobals() })

async function browserClock() {
  let now = 0
  let id = 0
  const requests = new Map<number, FrameRequestCallback>()
  const timers = new Map<number, { run: () => void, at: number }>()
  const frames: number[] = []
  vi.stubGlobal('self', { postMessage: vi.fn() })
  vi.stubGlobal('performance', { now: () => now })
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    requests.set(++id, callback)
    return id
  })
  vi.stubGlobal('cancelAnimationFrame', (handle: number) => requests.delete(handle))
  const worker = await webWorld(bytes => {
    const { message } = readWorldPacket(bytes)
    if (message.type === 'frame') frames.push(message.stepStats.steps)
    return true
  }, error => { throw error })
  vi.stubGlobal('setTimeout', (run: () => void, delay: number) => {
    timers.set(++id, { run, at: now + delay })
    return id
  })
  vi.stubGlobal('clearTimeout', (handle: number) => timers.delete(handle))
  function alarm() {
    expect(timers.size).toBe(1)
    return timers.values().next().value!
  }
  function fire(at = alarm().at) {
    const { run } = alarm()
    timers.clear()
    now = at
    run()
  }
  function refresh(at: number) {
    expect(requests.size).toBe(1)
    const callback = requests.values().next().value!
    requests.clear()
    now = at
    callback(now)
  }
  function pause(at: number, paused: boolean) {
    now = at
    worker.send(encodeWorldCommand({ type: 'setPaused', paused }))
  }
  worker.send(encodeWorldCommand(start(60, 1)))
  return { frames, alarm, fire, refresh, pause, requests, timers, close: worker.close }
}

it('rounds timer delays up and samples a pair of refreshes without pumping on either', async () => {
  const run = await browserClock()
  const first = run.alarm()
  expect(first.at).toBe(17)
  run.refresh(0)
  run.refresh(1000 / 60)
  expect(run.alarm()).toBe(first)
  run.fire()
  expect(run.alarm().at).toBe(17 + 22)
  expect(run.requests.size).toBe(0)
  run.pause(1001, true)
  expect(run.alarm().at).toBe(1501)
  expect(run.requests.size).toBe(0)
  run.pause(1001, false)
  expect(run.requests.size).toBe(1)
  run.close()
  expect(run.requests.size).toBe(0)
  expect(run.timers.size).toBe(0)
})

it('uses a matching refresh after a coarse alarm and keeps one timer if refreshes stop', async () => {
  const run = await browserClock()
  const frame = (step: number) => step * 1000 / 60 + 0.3
  run.refresh(frame(1))
  run.fire(31.2)
  for (let n = 2; n <= 65; n++) {
    run.refresh(frame(n))
    expect(run.alarm().at).toBeCloseTo(frame(n) + 21)
  }
  run.fire()
  run.fire()
  expect(run.frames).toEqual(Array.from({ length: 67 }, (_, i) => i + 1))
  run.pause(frame(68), true)
  const paused = run.alarm()
  run.refresh(frame(69))
  expect(run.alarm()).toBe(paused)
  expect(run.requests.size).toBe(0)
  run.close()
})

it('resamples after a late alarm and returns to the timer after eight seconds', async () => {
  const run = await browserClock()
  const frame = (step: number) => step * 1000 / 60 + 0.3
  run.refresh(frame(0))
  run.refresh(frame(1))
  expect(run.requests.size).toBe(0)
  run.fire(31.2)
  run.refresh(frame(2))
  run.fire()
  for (let n = 3; n <= 481; n++) run.refresh(frame(n))
  const backup = run.alarm()
  run.refresh(frame(482))
  expect(run.requests.size).toBe(0)
  expect(run.alarm()).toBe(backup)
  run.fire()
  expect(run.frames.at(-1)).toBe(482)
  run.close()
})
