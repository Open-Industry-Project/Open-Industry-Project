/** Sample two consecutive worker animation callbacks. Keep requesting them
 * while a matching display can wake the worker before a coarse timer. */
export function workerRefresh(observe: (end: number, interval: number) => boolean) {
  let supported = typeof requestAnimationFrame === 'function'
  let pending: number | undefined
  let last = 0
  function request(callback: FrameRequestCallback) {
    if (!supported) return
    try {
      pending = requestAnimationFrame(callback)
    } catch {
      // Nested DedicatedWorkers expose requestAnimationFrame in Chromium but throw on call.
      supported = false
      pending = undefined
    }
  }
  function second(end: number) {
    const interval = end - last
    last = end
    // A synchronous pump can call sample() again during this callback.
    const again = supported && observe(end, interval)
    pending = undefined
    if (again) request(second)
  }
  return {
    sample() {
      if (pending !== undefined) return
      request(start => {
        last = start
        request(second)
      })
    },
    stop() {
      supported = false
      if (pending !== undefined) cancelAnimationFrame(pending)
      pending = undefined
    },
  }
}
