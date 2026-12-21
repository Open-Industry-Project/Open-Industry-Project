import app from '../../vite.config.ts'
import verify from '../verify-engine/vitest.config.mjs'
import factory from './vitest.config.mjs'

const suite = process.env.OIP_INDUSTRIAL_SUITE
const base = suite === 'test' ? app : suite === 'verify' ? verify : factory
export default {
  ...base,
  test: suite === 'demo' ? { ...base.test, include: ['scripts/bench-factory/pallet.bench.ts'] } : base.test,
}
