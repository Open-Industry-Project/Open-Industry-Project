import bench from '../bench-sim/vitest.config.mjs'

export default {
  ...bench,
  test: {
    ...bench.test,
    include: ['scripts/bench-parts/*.test.ts'],
    pool: 'forks',
    execArgv: ['--expose-gc'],
  },
}
