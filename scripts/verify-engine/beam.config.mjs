import bench from './vitest.config.mjs'

// Give each world its own query implementation only during the comparison.
export default {
  ...bench,
  test: { ...bench.test, env: { OIP_BEAMS: "1" } },
  plugins: [{
    name: 'beam-comparison',
    enforce: 'pre',
    transform(code, id) {
      if (!id.endsWith('/src/sim/sensorRegistry.ts')) return
      return code.replace('export class SensorRegistry {', 'export class SensorRegistry { castRows = castBeamRows;')
        .replaceAll('castBeamRows(', 'this.castRows(')
    },
  }],
}
