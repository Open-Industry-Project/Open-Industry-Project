// The Rust host and the browser use the same optimized editor and models.
import { execFileSync, spawn } from 'node:child_process'
import console from 'node:console'
import process from 'node:process'
import { cpSync, existsSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { cargoBin } from './build-engine.mjs'
import { buildVersion } from './lib/build-id.mjs'
import { nativeBinaryName, releaseFolder } from './lib/nativePaths.mjs'
import { desktopTargets, stageDesktop } from './native-stage.mjs'
import { cefSdk, stageCef } from './lib/nativeCef.mjs'
import { plctagSdk, stagePlctag } from './lib/nativePlctag.mjs'

if (!['win32', 'darwin', 'linux'].includes(process.platform)) {
  throw Error(`Unsupported native desktop platform: ${process.platform}.`)
}
const root = resolve(import.meta.dirname, '..')
const app = join(root, 'apps/native')
const target = join(app, 'target')
const build = process.argv.includes('--build')
const dev = process.argv.includes('--dev')
const skipRust = dev && process.argv.includes('--no-rust')
if (build && dev) throw Error('Choose either --build or --dev.')
// A desktop build can stage its own optimized editor while browser tests
// continue to serve the workspace dist directory.
const dist = build && process.env.OIP_NATIVE_DIST ? resolve(process.env.OIP_NATIVE_DIST) : join(root, 'dist')

function needsEditor() {
  const shell = join(dist, 'app/index.html')
  if (!existsSync(shell) || !readdirSync(join(dist, 'assets')).some(name => /^native-.*\.js$/.test(name))) return true
  const built = statSync(shell).mtimeMs
  for (const dir of ['src', 'app', 'public', 'engine/renderer/web']) {
    for (const entry of readdirSync(join(root, dir), { recursive: true, withFileTypes: true })) {
      if (entry.isFile() && !/\.test\.tsx?$/.test(entry.name) && statSync(join(entry.parentPath, entry.name)).mtimeMs > built) return true
    }
  }
  return statSync(join(root, 'vite.config.ts')).mtimeMs > built
}

if (!build && !dev && needsEditor()) {
  execFileSync(process.execPath, [process.env.npm_execpath, 'run', 'build'], { cwd: root, stdio: 'inherit' })
}
const flags = ['--release', '--locked', '--target-dir', target]
const output = join(target, build ? releaseFolder : 'desktop-dev')
const exe = join(output, nativeBinaryName)

async function stageProgram(sdk) {
  const headlessName = process.platform === 'win32' ? 'oip-headless.exe' : 'oip-headless'
  const headlessDst = process.platform === 'darwin'
    ? join(output, 'Open Industry Project.app/Contents/MacOS', headlessName)
    : join(output, headlessName)
  await stageCef(sdk, output, join(target, 'release'))
  cpSync(join(target, 'release', headlessName), headlessDst)
  // The program looks for libplctag beside itself.
  stagePlctag(await plctagSdk(target), dirname(headlessDst))
}

if (!(skipRust && existsSync(exe))) {
  const plan = join(target, 'palletizer.world.json')
  execFileSync(process.execPath, ['scripts/native-world.mjs', '--out', plan], { cwd: root, stdio: 'inherit' })
  const sdk = await cefSdk(target)
  execFileSync(cargoBin, ['build', ...desktopTargets(process.platform), ...flags], {
    cwd: app, stdio: 'inherit', env: { ...process.env, OIP_BUILTIN_WORLD: plan, OIP_BUILD_VERSION: buildVersion() },
  })
  const distDst = process.platform === 'darwin'
    ? join(output, 'Open Industry Project.app/Contents/MacOS/dist')
    : join(output, 'dist')
  if (build) {
    await stageDesktop(output, dist, async () => {
      await stageProgram(sdk)
      cpSync(dist, distDst, { recursive: true })
    })
    console.log('Launch', exe)
    process.exit(0)
  }
  await stageProgram(sdk)
}

async function waitForVite(url, child) {
  const deadline = Date.now() + 20000
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw Error(`Vite dev server exited early (${child.exitCode}).`)
    try {
      const response = await fetch(`${url}/app/`)
      if (response.ok) return
    } catch { /* waiting for Vite to bind */ }
    await delay(150)
  }
  throw Error(`Timed out waiting for Vite dev server at ${url}`)
}

if (dev) {
  let vite
  let devUrl = process.env.OIP_DEV_URL
  if (!devUrl) {
    const port = Number(process.env.OIP_DEV_PORT) || 5173
    devUrl = `http://127.0.0.1:${port}`
    vite = spawn(process.execPath, [
      join(root, 'node_modules/vite/bin/vite.js'),
      '--host', '127.0.0.1', '--port', String(port), '--strictPort',
    ], { cwd: root, stdio: 'inherit' })
  }
  try {
    if (vite) await waitForVite(devUrl, vite)
    execFileSync(exe, [], { cwd: app, stdio: 'inherit', env: { ...process.env, OIP_DEV_URL: devUrl } })
  } finally {
    vite?.kill()
  }
} else {
  // Without a dist folder beside it the program opens the workspace's.
  execFileSync(exe, [], { cwd: app, stdio: 'inherit' })
}
