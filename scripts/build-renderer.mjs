// The editor uses checked-in modules. Only rebuilding them needs Cargo and wasm-bindgen.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { buildWasm, cargo, cargoBin, sourceHash } from './build-engine.mjs'
import { buildRustLicenses } from './lib/rust-licenses.mjs'

const engine = resolve(import.meta.dirname, '../engine')
const web = join(engine, 'renderer/web')
const tool = join(engine, 'target/tools/bin', 'wasm-bindgen' + (process.platform === 'win32' ? '.exe' : ''))
const version = readFileSync(join(engine, 'renderer/Cargo.toml'), 'utf8').match(/^wasm-bindgen = "=(.+)"/m)[1]

export function setupRenderer() {
  cargo('install', 'wasm-bindgen-cli', '--version', version, '--root', 'target/tools', '--target-dir', 'target/tool-build')
}

export function buildRenderer(output, compat = false) {
  if (!existsSync(tool) || execFileSync(tool, ['--version'], { encoding: 'utf8' }).trim() !== 'wasm-bindgen ' + version) {
    throw Error('Run npm run build-renderer -- --setup to install wasm-bindgen ' + version)
  }
  const name = compat ? 'oip_webgl' : 'oip_renderer'
  const flags = compat ? ['--no-default-features', '--features', 'webgl'] : []
  const input = buildWasm('renderer', 'web', flags)
  mkdirSync(output, { recursive: true })
  execFileSync(tool, ['--target', 'web', '--out-dir', output, '--out-name', name, input], { stdio: 'inherit' })
}

function artifact(compat, check) {
  const name = compat ? 'oip_webgl' : 'oip_renderer'
  if (!check) buildRenderer(web, compat)
  const bytes = readFileSync(join(web, name + '_bg.wasm'))
  if (!WebAssembly.validate(bytes)) throw Error('Invalid renderer module ' + name)
  const digest = sourceHash('renderer', bytes, ['.js', '.d.ts'].map(ext => 'renderer/web/' + name + ext))
  const path = join(web, name + '.sha256')
  if (!check) writeFileSync(path, digest + '\n')
  else if (readFileSync(path, 'utf8').trim() !== digest) throw Error('Run npm run build-renderer to refresh ' + name)
  console.log(name, bytes.length, 'bytes')
}

export function rendererModules(mode) {
  if (mode === '--setup') setupRenderer()
  const check = mode === '--verify-source'
  if (mode !== '--compat') artifact(false, check)
  artifact(true, check)
  if (!check) buildRustLicenses('renderer', cargoBin)
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) rendererModules(process.argv[2])
