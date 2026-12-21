// Ten 2 m beds per lane. All boxes start on a bed and have room to
// travel for the entire measurement window without crossing a lane end.
export const scales = [[500, 100], [2000, 500], [5000, 1000], [10000, 2500], [25000, 5000]]
export const modes = ['idle', 'production', 'congested', 'ramp']
export const kinds = ['oip.roller-conveyor', 'oip.diffuse-sensor', 'oip.box']

// Per lane the ten decks and their fixtures use 40 bodies. Two frame
// rails merge across the row. Check the count against each built world.
export const requiredBodies = ({ parts, cargo }) => (parts / 20) * 42 + cargo + 1

export function cases(env) {
  const rows = []
  const selected = env.FACTORY_PARTS ? new Set(env.FACTORY_PARTS.split(',').map(Number)) : null
  const sizes = selected?.has(1000) ? [...scales, [1000, 200]].sort((a, b) => a[0] - b[0]) : scales
  if (selected && [...selected].some(n => !sizes.some(([parts]) => parts === n))) throw new Error('Unknown FACTORY_PARTS')
  for (const [parts, cargo] of sizes) {
    if (selected && !selected.has(parts)) continue
    // A full run takes several minutes and can render hundreds of millions of triangles.
    if (!env.FACTORY_PARTS && env.FACTORY_EXPAND !== '1' && parts > 2000) continue
    for (const mode of modes) {
      if (mode === 'ramp' && !env.FACTORY_MODE) continue
      if (!env.FACTORY_MODE || env.FACTORY_MODE === mode) rows.push({ parts, cargo: env.FACTORY_CARGO ? Number(env.FACTORY_CARGO) : cargo, mode })
    }
  }
  if (!rows.length) throw new Error('Unknown FACTORY_PARTS or FACTORY_MODE')
  if (rows.some(r => !Number.isInteger(r.cargo / (r.parts / 20)) || r.cargo <= 0 || r.cargo > r.parts / 4)) throw new Error('Use 1 to 5 boxes per lane')
  return rows
}

export function factory({ parts: installed, cargo, mode }) {
  const lanes = installed / 20
  const columns = Math.ceil(Math.sqrt(lanes / 10))
  const parts = [], inputs = [], outputs = [], logic = []
  for (let lane = 0; lane < lanes; lane++) {
    const x = (lane % columns) * 22
    const z = Math.floor(lane / columns) * 2.2
    const add = (kind, index, position, params) => parts.push({
      type: 'part', id: 'p' + lane + '_' + kind + '_' + index, packageId: kinds[kind], position, rotationY: 0, params,
    })
    const run = 'Run' + lane
    const eyes = []
    for (let i = 0; i < 10; i++) {
      const center = x + 2 * i + 1
      const tag = 'Eye' + lane + '_' + i
      eyes.push(tag)
      const backPressure = mode === 'congested' && i === 9
      add(0, i, [center, 1, z], { length: 2, width: 1, standHeight: 1,
        speed: backPressure ? -0.6 : 0.6, accelTime: 0, decelTime: 0, runTag: run,
        ...(mode === 'ramp' && lane === 0 && i === 0 ? { speedTag: 'RampSpeed', fpmUnits: false } : {}),
      })
      add(1, i, [center, 1.08, z - 0.65], { tag, maxRange: 1.3, showBeam: false })
    }
    const count = cargo / lanes
    for (let i = 0; i < count; i++) {
      const along = mode === 'congested' ? 18 + (i - (count - 1) / 2) * 0.405 : 0.5 + i * 2.5
      add(2, i, [x + along, 1.205, z], { length: 0.4, height: 0.4, width: 0.4, mass: 5 })
    }
    inputs.push(eyes.join(', ') + ' : BOOL;')
    outputs.push(run + ', Occupied' + lane + ' : BOOL;')
    logic.push('Occupied' + lane + ' := ' + eyes.join(' OR ') + ';', run + ' := ' + (mode === 'idle' ? 'FALSE' : 'TRUE') + ';')
  }
  if (mode === 'ramp') {
    outputs.unshift('RampSpeed : REAL;')
    logic.push('IF RampSpeed >= 0.69 THEN RampSpeed := 0.55; ELSE RampSpeed := RampSpeed + 0.005; END_IF;')
  }
  const program = ['VAR_INPUT', ...inputs, 'END_VAR', 'VAR_OUTPUT', ...outputs, 'END_VAR', ...logic].join('\n')
  return { parts, program }
}

export function distribution(samples) {
  const sorted = [...samples].sort((a, b) => a - b)
  const at = p => sorted[Math.ceil(p * sorted.length) - 1]
  return { mean: sorted.reduce((a, b) => a + b, 0) / sorted.length, p95: at(0.95), p99: at(0.99), max: at(1) }
}
