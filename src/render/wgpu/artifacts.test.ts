import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

it('ships both browser targets with bindings matching the Rust renderer', () => {
  execFileSync(process.execPath, ['scripts/build-renderer.mjs', '--verify-source'])
})

it('installs the editor without the retired scene graph or physics libraries', () => {
  const { packages } = JSON.parse(readFileSync('package-lock.json', 'utf8'))
  const retired = /(?:^|\/)node_modules\/(?:three|three-mesh-bvh|@types\/three|jolt-physics)$/
  expect(Object.keys(packages).filter(name => retired.test(name))).toEqual([])
})
