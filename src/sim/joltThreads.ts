// Which Jolt build the sim worker loads: the threaded one where the machine can spare the cores, the single-thread
// one everywhere else. Both give the same run (mtDeterminism.test.ts), so the choice changes speed only.

/** The fewest logical cores the threaded build is loaded on unasked. Its job threads (joltWorkerLimit caps them at cores - 2)
 *  share the machine with the render thread, the sim worker and the controller's worker. 8 is a cautious choice,
 *  not a measured one. */
export const JOLT_THREADS_MIN_CORES = 8

/** Stay within the build's worker pool. Requesting more can deadlock startup.
 * Leave room for rendering and the controller. Benchmarks can lower the cap. */
export function joltWorkerLimit(cores: number, cap?: number): number {
  const limit = Math.max(1, Math.min(cores - 2, 8))
  if (cap === undefined) return limit
  if (!Number.isInteger(cap) || cap < 1 || cap > limit) throw new Error(`Expected 1 to ${limit} Jolt workers`)
  return cap
}

/** 'on' and 'off' are the page's ?joltthreads and ?joltthreads=0. */
export type JoltThreadsMode = 'auto' | 'on' | 'off'

/** The sim worker's name token for the page's query. A worker cannot read the page's query, so it rides the name. */
export function joltThreadsToken(params: URLSearchParams | null): string {
  if (!params?.has('joltthreads')) return ''
  return params.get('joltthreads') === '0' ? '-nothreads' : '-threads'
}

export function joltThreadsMode(workerName: string): JoltThreadsMode {
  return workerName.includes('-nothreads') ? 'off' : workerName.includes('-threads') ? 'on' : 'auto'
}

/** Whether to load the threaded build. It needs SharedArrayBuffer, which only a cross-origin isolated context has,
 *  so no mode gets it without isolation. `cores` is navigator.hardwareConcurrency, 0 when the browser gives none. */
export function joltThreadsWanted(mode: JoltThreadsMode, cores: number, isolated: boolean): boolean {
  if (mode === 'off' || !isolated) return false
  return mode === 'on' || cores >= JOLT_THREADS_MIN_CORES
}
