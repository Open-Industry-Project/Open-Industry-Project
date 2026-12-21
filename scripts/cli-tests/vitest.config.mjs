export default {
  test: {
    environment: 'node',
    testTimeout: 180000,
    include: ['scripts/cli-tests/*.test.{mjs,ts}'],
    setupFiles: ['src/core/lockdown.testSetup.ts', 'src/plc/reference.testSetup.ts'],
  },
}
