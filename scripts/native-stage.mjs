import { randomUUID } from 'node:crypto'
import { readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// Cargo filters targets across all selected packages. Windows needs the CEF
// library and every platform stages a separate simulation executable.
export function desktopTargets(platform) {
  const editor = platform === 'win32' ? ['--lib'] : ['--bin', 'oip-native']
  return ['-p', 'oip-native', '-p', 'oip-headless', ...editor, '--bin', 'oip-headless']
}

// The manifest is the ready flag for the entire stage, including Chromium and both native executables.
export async function stageDesktop(stage, dist, populate) {
  const marker = join(stage, 'desktop-assets.json')
  rmSync(marker, { force: true })
  await populate()
  // Old hashed bundles may still exist in the staging directory.
  const assets = readdirSync(dist, { recursive: true }).filter(name => statSync(join(dist, name)).isFile())
  const temp = join(stage, '.assets-' + randomUUID() + '.json')
  try {
    writeFileSync(temp, JSON.stringify(assets.map(name => name.replaceAll('\\', '/'))), { flag: 'wx' })
    renameSync(temp, marker)
  } finally {
    rmSync(temp, { force: true })
  }
}

export function stageVersion(stage) {
  const { ino, birthtimeNs, mtimeNs } = statSync(join(stage, 'desktop-assets.json'), { bigint: true })
  return [ino, birthtimeNs, mtimeNs].join('/')
}
