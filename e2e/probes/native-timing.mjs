// The editor receives acknowledgements for only a subset of Play draws.
// Drain a bounded trace on the Rust thread at both ends of the interval.
export async function readTimings() {
  const host = window.__oipNative
  if (!host) return null
  const response = await fetch('/__native/' + host.token + '/timings', { method: 'POST' })
  if (!response.ok) throw Error(await response.text())
  return response.json()
}

function distribution(values) {
  const a = values.filter(Number.isFinite).sort((x, y) => x - y)
  if (!a.length) return null
  const percentile = p => +a[Math.ceil(a.length * p) - 1].toFixed(3)
  return { n: a.length, mean: +(a.reduce((x, y) => x + y, 0) / a.length).toFixed(3),
    p50: percentile(.5), p95: percentile(.95), p99: percentile(.99) }
}

export function frameTiming({ frames, wakes, misses, discarded, periods, busy }) {
  if (discarded) throw Error('Native timing trace overflow')
  const samples = frames.filter(f => f.id)
  const deltas = frames.slice(1).map((f, i) => f.at - frames[i].at)
  // An editor redraw can reapply an earlier blend of the same source ID.
  // A stream change still belongs to the same continuous Play interval.
  const visualSteps = []
  for (let i = 1; i < frames.length; i++) {
    const a = frames[i - 1].visual, b = frames[i].visual
    if (Number.isFinite(a) && Number.isFinite(b)) visualSteps.push((b - a) * 1000)
  }
  let skipped = 0, repeated = 0, stale = 0, changes = 0
  const publications = []
  for (const [i, f] of samples.entries()) {
    const prev = samples[i - 1]
    if (!prev || prev.stream !== f.stream) {
      changes++
      continue
    }
    const gap = (f.id - prev.id) >>> 0
    if (!gap) repeated++
    else if (gap > 0x7fffffff) stale++
    else {
      skipped += gap - 1
      publications.push(f.period)
    }
  }
  // A frame statistic may still describe the previous refresh. Keep the
  // distinct DXGI observations, including gaps when we missed a refresh.
  const display = frames.flatMap(f => f.display ? [f.display] : [])
    .filter(([id], i, all) => !i || all[i - 1][0] !== id)
  const first = display[0], last = display.at(-1)
  const span = frames.at(-1)?.at - frames[0]?.at
  const times = key => distribution(frames.map(f => f[key]))
  return { frames: frames.length, autonomous: frames.filter(f => f.autonomous).length,
    hz: span > 0 ? +(1000 * deltas.length / span).toFixed(2) : null,
    dxgi: last?.[3] > first?.[3] && last[1] > first[1] && last[0] > first[0] ? {
      observations: display.length, presents: last[0] - first[0], refreshes: last[1] - first[1],
      refreshHz: 1000 * (last[2] - first[2]) / (last[3] - first[3]),
    } : null,
    wakes, misses, busy, samples: samples.length, streams: changes, skipped, repeated, stale,
    visualRegressions: visualSteps.length ? visualSteps.filter(ms => ms < -1e-6).length : null,
    visualStep: distribution(visualSteps),
    interpolated: samples.filter(f => f.delay > 0).length, interval: distribution(deltas),
    cpu: times('cpu'), acquire: times('acquire'), present: times('present'),
    publication: distribution(publications), allPublications: distribution(periods?.filter(v => v > 0) ?? []),
    publicationToPresent: times('age'),
    visualDelay: distribution(samples.map(f => f.delay)) }
}
