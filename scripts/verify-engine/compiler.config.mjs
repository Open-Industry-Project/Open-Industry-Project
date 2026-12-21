// Run the PLC suite as the program and simulation workers do.
import bench from '../bench-sim/vitest.config.mjs'

export default {
  ...bench,
  test: {
    ...bench.test,
    include: ['src/plc/**/*.test.ts'],
    setupFiles: [...bench.test.setupFiles, 'scripts/verify-engine/compiler-setup.mjs'],
    sequence: { setupFiles: 'list' },
    testTimeout: 120000,
  },
}
