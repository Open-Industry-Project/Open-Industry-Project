import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

it('reports a broken GPU lease directory immediately, even with no other runner', () => {
  // Use a file as the parent directory. A separate process bounds a synchronous retry loop.
  const url = new URL('./_lease.mjs', import.meta.url).href
  const { error, status, stderr } = spawnSync(process.execPath, [
    '--input-type=module', '-e', `import { acquireLease } from ${JSON.stringify(url)}; await acquireLease()`,
  ], {
    env: { ...process.env, LOCALAPPDATA: fileURLToPath(import.meta.url), OIP_E2E_LEASE: '', OIP_E2E_LEASE_OFF: '' },
    encoding: 'utf8',
    timeout: 5000,
  })
  expect(error).toBeUndefined()
  expect(status).toBe(1)
  expect(stderr).toContain('oip-e2e-gpu.lock')
  expect(stderr).toMatch(/ENOTDIR|ENOENT|EACCES/)
})
