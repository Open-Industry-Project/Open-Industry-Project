import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'

const dir = mkdtempSync(join(tmpdir(), 'oip-old-project-'))
afterEach(() => rmSync(dir, { recursive: true, force: true }))

it('--write keeps the settings a catalog part saved as JavaScript is replaced from', () => {
  // the switch says the tag was not in use, so without it the next open would connect the tag
  const versions = 'test-corpus/parts/oip.belt-conveyor/'
  const { behavior, params: _params, ...manifest } = readdirSync(versions)
    .map((file) => JSON.parse(readFileSync(versions + file, 'utf8')))
    .find((pkg) => pkg.commsParam && pkg.behavior.includes('definePart'))
  const part = join(dir, 'parts', 'belt')
  const save = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n')
  mkdirSync(part, { recursive: true })
  writeFileSync(join(part, 'behavior.js'), behavior)
  save(join(part, 'manifest.json'), manifest)
  save(join(dir, 'project.json'), { version: 9, name: 'Old line', scene: 'scene.json', packages: ['parts/belt'] })
  save(join(dir, 'scene.json'), {
    version: 4,
    parts: [{ id: 'belt', type: 'part', packageId: manifest.id, position: [0, 0, 0], rotationY: 0, params: { enableComms: false, runningTag: 'Unused', typo: 1 } }],
  })
  const run = spawnSync(process.execPath, ['scripts/validate-project.mjs', dir, '--write'], { encoding: 'utf8' })
  expect(run.status, run.stderr).toBe(0)
  expect(run.stdout).toContain('comms were switched off')
  expect(JSON.parse(readFileSync(join(dir, 'scene.json'), 'utf8')).parts[0].params).toEqual({ enableComms: false, runningTag: 'Unused' })
})
