import { existsSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { expect, it } from 'vitest'
import { targetDir } from '../build-engine.mjs'

// A crate with a lockfile is a workspace of its own. In a shared folder it would link the engine
// workspace's build of a crate they both use.
it('builds each Rust workspace in a target folder of its own', () => {
  const engine = resolve(import.meta.dirname, '../../engine')
  const own = readdirSync(engine).filter(name => existsSync(resolve(engine, name, 'Cargo.lock')))
  const built = own.map(name => targetDir(name === 'plc-host' ? 'compiler' : name)).filter(dir => dir !== 'target')
  expect(built).toContain('target/compiler')
  expect(new Set(built).size).toBe(built.length)
  for (const name of ['runtime', 'kernel', 'motion', 'guided', 'contact']) expect(targetDir(name)).toBe('target')
})
