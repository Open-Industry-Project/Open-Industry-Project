// In-flight GLB count, for the viewport "Loading models…" indicator. Parts render
// a procedural placeholder until their model streams in (and swaps over), so this
// is the signal that better geometry is still arriving.
let inFlight = 0
const progressListeners = new Set<(inFlight: number) => void>()
function emitProgress(): void {
  for (const cb of progressListeners) cb(inFlight)
}

/** subscribe to the count of in-flight model loads; fires immediately with the current count */
export function onModelLoadProgress(cb: (inFlight: number) => void): () => void {
  progressListeners.add(cb)
  cb(inFlight)
  return () => {
    progressListeners.delete(cb)
  }
}

// Speculative-warm depth. While > 0, loadPartModel treats fetches as background (untracked), so the
// hover/idle catalog warm (view.warmPart → createPartVisual) never lights the "Loading models…" pill -
// that pill is for geometry a placed part is still waiting on, not preloading. A counter (not a bool) so
// nested/concurrent warms compose. The warm build's loadPartModel calls run synchronously inside the fn,
// so they observe the flag; the async swap that follows is already cached and untracked.
let warmDepth = 0
/** true while a speculative catalog/hover warm is building - such loads stay off the quiet signal */
export function isSpeculativeWarm(): boolean {
  return warmDepth > 0
}

export function runSpeculativeWarm<T>(fn: () => T): T {
  warmDepth++
  try {
    return fn()
  } finally {
    warmDepth--
  }
}

// ---- what the app itself considers speculation ----------------------------
//
// Every fetch started inside a speculative warm, in call order. The first-load gate
// (e2e/verify-first-load.mjs) reads this through the __oip hook to tell the user's own scene bytes
// apart from speculation. It is recorded where the app decides whether a load counts toward the quiet
// signal. A gate that guessed from a list of "parts not in the demo" would fail when the demo gains
// one, and pass vacuously when a canary becomes a scene part.
//
// Bounded by distinct urls, not by warm count: every call site sits behind a cache miss, so a
// repeated hover/sweep of the same part records nothing.
const speculativeFetchLog: { url: string; at: number }[] = []

/** record `url` if we are inside a speculative warm; a no-op otherwise, so callers needn't check */
export function noteSpeculativeFetch(url: string): void {
  if (warmDepth > 0) speculativeFetchLog.push({ url, at: Math.round(performance.now()) })
}

/** URLs a speculative warm (catalog sweep, hover preload, thumbnails) fetched, with start times */
export function speculativeFetches(): readonly { url: string; at: number }[] {
  return speculativeFetchLog
}

// ---- "the user's own assets are quiet" signal ------------------------------
//
// Unlike the `inFlight` pill (models only), this counts every non-speculative fetch, models and
// textures (parts/sdk/materials.ts included), for the idle catalog warm (controller.warmCatalog),
// which must not spend bandwidth on unseen parts while visible ones are still arriving.
//
// Not `modelsSettled()`: that snapshots the cache at call time, so it would resolve once the building
// settles, before the parts have requested anything, and the sweep would race them (throttled prod demo:
// ~9 s of visible pop-in after the cover lifted).
//
// "Quiet" = nothing in flight for a continuous QUIET_MS, so a gap between parts' fetches doesn't
// read as done. A new load re-arms it; the waiter's cap bounds a wedged fetch.
const QUIET_MS = 500
const QUIET_CAP_MS = 30000
let assetsInFlight = 0
let quietTimer: ReturnType<typeof setTimeout> | undefined
const quietWaiters = new Set<() => void>()

function scheduleQuiet(): void {
  if (quietTimer) clearTimeout(quietTimer)
  const t = setTimeout(() => {
    quietTimer = undefined
    if (assetsInFlight > 0) return // a load re-armed us; its settle will schedule the next window
    for (const w of [...quietWaiters]) w()
    quietWaiters.clear()
  }, QUIET_MS) as unknown as { unref?: () => void }
  ;(t as { unref?: () => void }).unref?.()
  quietTimer = t as unknown as ReturnType<typeof setTimeout>
}

/**
 * Mark one non-speculative asset fetch as in flight; call the returned fn when it settles
 * (idempotent). Speculative warms must not call this: the quiet signal exists to hold them back.
 */
export function beginAssetLoad(): () => void {
  assetsInFlight++
  if (quietTimer) {
    clearTimeout(quietTimer)
    quietTimer = undefined
  }
  let settled = false
  return () => {
    if (settled) return
    settled = true
    assetsInFlight--
    if (assetsInFlight === 0) scheduleQuiet()
  }
}

/** Resolves once no non-speculative asset has been in flight for QUIET_MS (or at a hard cap). */
export function whenAssetsQuiet(): Promise<void> {
  return new Promise((resolve) => {
    quietWaiters.add(resolve)
    if (assetsInFlight === 0 && !quietTimer) scheduleQuiet()
    const cap = setTimeout(() => {
      quietWaiters.delete(resolve)
      resolve()
    }, QUIET_CAP_MS) as unknown as { unref?: () => void }
    cap.unref?.()
  })
}

/** true while any non-speculative asset fetch is outstanding (the sweep yields on this) */
export function assetsBusy(): boolean {
  return assetsInFlight > 0
}

/** count a load as in-flight until it settles (the gated wrapper includes the building-gate wait) */
export function trackModel<T>(p: Promise<T>): Promise<T> {
  inFlight++
  emitProgress()
  const endAsset = beginAssetLoad()
  const done = (): void => {
    inFlight--
    emitProgress()
    endAsset()
  }
  void p.then(done, done)
  return p
}

// Building-first ordering. building/* models and textures (gateBuildingLoad) are requested at
// module import; gating every other fetch behind them keeps parts from competing for bandwidth,
// so the environment loads first, fully textured. Parts show their procedural fallback meanwhile.
//
// Two signals share the "building assets settled" promise with different fallback timeouts:
//   - the gate (openGate / buildingGate) releases the other parts. It has a short 6 s fallback so a
//     building-less scene or stalled fetch never blocks them.
//   - the cover signal (settleCover / whenBuildingReady) lifts the loading cover. Lifting early
//     reveals untextured white walls (empty BaseColor until the webp decodes, parts/building.ts),
//     so it waits for the textures and falls back only after a long cap for a wedged fetch. A 6 s
//     cover timeout would flash white walls on a slow edge.
//
// A load can be cover-only: the cover waits for it, the gate does not. This is for non-shell scenery
// like the dock-door bay's maps (dockDoor.ts, ~0.5 MB), which must load before the reveal. Gating them
// into both signals would push gate-open from 4.4 s to 5.8 s and delay the whole scene.
const GATE_TIMEOUT_MS = 6000
const COVER_TIMEOUT_MS = 20000
const buildingLoads: Promise<unknown>[] = []
const coverOnlyLoads: Promise<unknown>[] = []
let openGate: () => void
const buildingGate = new Promise<void>((resolve) => {
  openGate = resolve
})
let settleCover: () => void
const coverReady = new Promise<void>((resolve) => {
  settleCover = resolve
})
let gateScheduled = false
let settleScheduled = false

// Wait for a synchronous batch of building loads. The viewport starts
// asynchronously, so an empty queue can mean no request has started yet.
function scheduleSettle(): void {
  if (settleScheduled) return
  settleScheduled = true
  queueMicrotask(() => {
    settleScheduled = false
    if (buildingLoads.length === 0 && coverOnlyLoads.length === 0) return
    // the gate waits for the shell only; the cover additionally waits for cover-only scenery. Neither chain can
    // reject: allSettled never does, and openGate / settleCover are promise resolvers.
    // eslint-disable-next-line oip/no-unhandled-then
    if (buildingLoads.length > 0) void Promise.allSettled(buildingLoads).then(() => openGate())
    // eslint-disable-next-line oip/no-unhandled-then
    void Promise.allSettled([...buildingLoads, ...coverOnlyLoads]).then(() => settleCover())
  })
}

function scheduleGateOpen(): void {
  scheduleSettle()
  if (gateScheduled) return
  gateScheduled = true
  // hard fallbacks: never strand other parts (short) or the cover (long) if the
  // building assets never resolve - including the building-less scene, where no load
  // ever registers and scheduleSettle() stays a no-op. unref so the timers don't keep
  // Node (tests) alive.
  const gateTimer = setTimeout(() => openGate(), GATE_TIMEOUT_MS) as unknown as { unref?: () => void }
  gateTimer.unref?.()
  const coverTimer = setTimeout(() => settleCover(), COVER_TIMEOUT_MS) as unknown as { unref?: () => void }
  coverTimer.unref?.()
}

/**
 * Resolves once the building's GLBs and textures have settled, or a long safety
 * timeout fires. This is the signal the first-load viewport cover waits on, so the
 * user never sees the flat procedural placeholder or the brief untextured-GLB
 * stage - only the finished, textured building. Not the part-release
 * gate (buildingGate): that opens after a short timeout to free the other parts,
 * which would lift the cover onto untextured walls. Scene parts are not gated by
 * this and keep streaming behind the "Loading models…" pill.
 */
export function whenBuildingReady(): Promise<void> {
  scheduleGateOpen() // arm the gate + cover (and their timeouts) even if nothing requested a load yet
  return coverReady
}

/**
 * Resolves when non-building fetches are released (the building's assets settled, or the short
 * fallback fired) - the same gate loadPartModel puts them behind. Exposed so the boot-time
 * scene-asset prefetch (editor/prefetchSceneAssets.ts) inherits the identical "building first"
 * ordering instead of racing it with raw fetches.
 */
export function whenBuildingGateOpen(): Promise<void> {
  scheduleGateOpen()
  return buildingGate
}

/**
 * Register a non-GLB building asset (e.g. a building texture) with the
 * building-first gate: it counts toward the loading indicator, and the gate that
 * holds back other parts won't open until it settles. Lets the building land
 * fully textured before boxes/robots compete for bandwidth. See loadPartModel.
 *
 * `coverOnly` registers it for the cover only, leaving the release gate free: use it for
 * building scenery that must be textured before the reveal but that other parts should not
 * queue behind (the dock-door bay's maps - see the note above the gate).
 */
export function gateBuildingLoad<T>(p: Promise<T>, opts?: { coverOnly?: boolean }): Promise<T> {
  scheduleGateOpen()
  const tp = trackModel(p)
  ;(opts?.coverOnly ? coverOnlyLoads : buildingLoads).push(tp)
  return tp
}
