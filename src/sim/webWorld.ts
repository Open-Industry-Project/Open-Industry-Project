import { versionedAssetUrl } from '../core/assetVersions'
import { openWorld, warmWorldModule } from './worldModule'
import { workerRefresh } from './workerRefresh'

let catalog: Promise<Uint8Array> | undefined

async function loadCatalog() {
  if (import.meta.env.SSR) {
    const { default: json } = await import('../../engine/world/web/catalog.json?raw')
    return new TextEncoder().encode(json)
  }
  const { default: url } = await import('../../engine/world/web/catalog.json?url')
  const response = await fetch(versionedAssetUrl(url))
  if (!response.ok) throw Error(`Could not load part catalog (${response.status})`)
  return new Uint8Array(await response.arrayBuffer())
}

export function worldCatalog() {
  return catalog ??= loadCatalog().catch(error => { catalog = undefined; throw error })
}

export async function warmWebWorld() {
  await Promise.all([worldCatalog(), warmWorldModule()])
}

/** The worker owns the timer. Rust chooses its next wake and advances only
 * whole fixed steps. Keep the pipe's send/receive order, even during a handoff. */
export async function webWorld(receive: (bytes: Uint8Array) => boolean, fail: (e: unknown) => void) {
  let closed = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const [world, bytes] = await Promise.all([
    openWorld(packet => { if (!closed && !receive(packet)) closed = true }),
    worldCatalog(),
  ])
  world.catalog(bytes)
  let pulse = performance.now()
  let sampleAt = pulse
  let expected = 0, coarseUntil = 0
  let live = false
  const display = workerRefresh((end, interval) => {
    if (closed || !live) return false
    if (!world.refresh(end, interval, performance.now() < coarseUntil)) return false
    clearTimeout(timer)
    pump()
    return live && !closed
  })
  function alarm() {
    if (live) {
      const now = performance.now()
      if (now >= coarseUntil && now - expected > 4) {
        coarseUntil = now + 8000
        sampleAt = now
      }
    }
    pump()
  }
  function pump() {
    if (closed) return
    live = false
    try {
      const ms = world.pump()
      if (ms < 0 || closed) return
      const now = performance.now()
      if (now - pulse >= 1000) {
        self.postMessage({ type: 'alive' })
        pulse = now
      }
      // Only sample during live wakes. A paused session sleeps for 500 ms.
      live = ms > 0 && ms <= 50
      if (live && now >= sampleAt) {
        sampleAt = now + 1000
        display.sample()
      }
      // Timers truncate fractional delays. Waking before the step is due
      // can cost a second, clamped timer before the worker publishes a pose.
      const delay = Math.ceil(ms)
      expected = now + delay
      timer = setTimeout(alarm, delay)
    } catch (error) { fail(error) }
  }
  return {
    prepareModules: world.prepareModules,
    send(data: Uint8Array) {
      if (closed) throw Error('Simulation closed')
      clearTimeout(timer)
      world.command(data)
      pump()
    },
    close() {
      closed = true
      clearTimeout(timer)
      display.stop()
      world.closeModules()
    },
  }
}
