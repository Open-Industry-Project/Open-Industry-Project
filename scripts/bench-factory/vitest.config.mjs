import bench from '../bench-parts/vitest.config.mjs'

export default {
  ...bench,
  test: {
    ...bench.test,
    include: ['scripts/bench-factory/*.test.ts'],
  },
}
