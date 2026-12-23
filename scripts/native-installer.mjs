// Installers of the staged desktop app (native:build): Setup.exe on Windows, AppImage and .deb on Linux.
//
//   npm run native:installer -- --version 2026.12.10 [--sign] [--out <folder>]
//
// Setup.exe goes out on the feed that the Electron app checks, so installed copies of that app update to this one.
// apps/native/packaging/builder.cjs has the settings that make that work. Nothing is uploaded or installed here.
import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { releaseFolder } from './lib/nativePaths.mjs'
import { stagedFiles } from './native-package.mjs'
import { stageVersion } from './native-stage.mjs'

const root = resolve(import.meta.dirname, '..')
const target = join(root, 'apps/native/target')
const packaging = join(root, 'apps/native/packaging')
/** The name in the company's certificate. The app runs no update that someone else signed. */
export const PUBLISHER = 'Automation Standard LLC'
export const FEED = 'https://downloads.openindustryproject.org/desktop/'

export function settings(args) {
  const { values } = parseArgs({ args, options: {
    version: { type: 'string' }, sign: { type: 'boolean', default: false }, out: { type: 'string' },
  } })
  // Three numbers: the updater in installed copies compares them as a semantic version.
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(values.version ?? '')) throw Error('Pass --version as three numbers, such as 2026.12.10.')
  return { version: values.version, sign: values.sign, out: resolve(values.out ?? join(target, 'installers')) }
}

/** The file's name in an installed app. The Electron app had these, and shortcuts and pinned icons point at them.
 *  Chromium's starter loads the library that has its own name, so the two change together. */
export function installedName(file, platform = process.platform) {
  if (platform === 'win32') return file.replace(/^oip-native\.(exe|dll)$/, 'Open Industry Project.$1')
  return file === 'oip-native' ? 'open-industry-project' : file
}

/** Collect the staged files under their installed names. release.json tells the app that it was installed and
 *  which version it is (apps/native/src/update.rs). */
export function assemble(stage, folder, version) {
  for (const file of stagedFiles(stage)) {
    const to = join(folder, installedName(file))
    mkdirSync(dirname(to), { recursive: true })
    try { linkSync(join(stage, file), to) } catch { copyFileSync(join(stage, file), to) }
  }
  writeFileSync(join(folder, 'release.json'), JSON.stringify({ version, feed: FEED, publisher: PUBLISHER }) + '\n')
}

/** Chromium's starter refuses to run when it is signed and chrome_elf.dll or the app's library is not, or is signed
 *  by someone else. */
const SIGNED = ['oip-native.exe', 'oip-native.dll', 'oip-headless.exe', 'chrome_elf.dll', 'libcef.dll']

/** Sign the program's own files in an assembled folder. */
export function signProgram(stage, folder, signFile) {
  for (const file of SIGNED) {
    // Signing writes into the file, which is still the staged one through its link.
    const path = join(folder, installedName(file, 'win32'))
    rmSync(path)
    copyFileSync(join(stage, file), path)
    console.log(basename(path), 'signed by', signFile(path))
  }
}

function build() {
  if (!['win32', 'linux'].includes(process.platform) || process.arch !== 'x64') throw Error('Installers are built on Windows x64 and Linux x64.')
  const windows = process.platform === 'win32'
  const { version, sign, out } = settings(process.argv.slice(2))
  if (sign && !windows) throw Error('Only the Windows installer is signed.')
  const stage = join(target, releaseFolder)
  if (!existsSync(join(stage, 'desktop-assets.json'))) throw Error('Run npm run native:build first.')
  const cli = join(packaging, 'node_modules/electron-builder/cli.js')
  if (!existsSync(cli)) throw Error('Run npm --prefix apps/native/packaging ci --ignore-scripts first.')
  const ready = stageVersion(stage)
  mkdirSync(out, { recursive: true })
  const folder = mkdtempSync(join(target, 'installer-'))
  try {
    assemble(stage, folder, version)
    if (sign) {
      const { signFile } = createRequire(import.meta.url)(join(packaging, 'sign.cjs'))
      signProgram(stage, folder, signFile)
    }
    // The .deb keeps the folder's mode, and mkdtemp makes one that only its owner can open. Installed, that is root.
    if (!windows) for (const path of [folder, join(folder, 'open-industry-project'), join(folder, 'oip-headless')]) chmodSync(path, 0o755)
    execFileSync(process.execPath, [cli, windows ? '--win' : '--linux', '--x64', '--prepackaged', folder,
      '--publish', 'never', '--config', 'builder.cjs'], {
      cwd: packaging, stdio: 'inherit',
      env: { ...process.env, OIP_INSTALLER_VERSION: version, OIP_INSTALLER_OUT: out, OIP_INSTALLER_SIGN: sign ? '1' : '' },
    })
    if (stageVersion(stage) !== ready) throw Error('Desktop staging changed while packaging. Retry after native:build.')
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
  if (!sign && windows) console.log('Unsigned: installed copies refuse this as an update.')
  console.log('Installers', out)
}

if (basename(process.argv[1] ?? '') === 'native-installer.mjs') build()
