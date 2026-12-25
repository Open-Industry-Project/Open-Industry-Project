// Normal Vite and part edits consume checked-in modules without a Rust toolchain.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, resolve } from 'node:path'
import { buildRustLicenses } from './lib/rust-licenses.mjs'
import { createHash } from 'node:crypto'

const root = resolve(import.meta.dirname, '..')
const dir = resolve(root, 'engine')
const modules = [
  ['runtime', 'src/core/oipRuntime.generated.ts'],
  ['kernel', 'src/sim/oipKernel.generated.ts'],
  ['motion', 'src/core/oipMotion.generated.ts'],
  ['guided', 'src/sim/oipGuided.generated.ts'],
]
const standalone = [
  ['axis', 'src/core/oipAxis.generated.ts'],
  ['plc-text', 'src/plc/oipPlcText.generated.ts'],
  ['modbus', 'src/plc/oipModbus.generated.ts'],
  ['s7', 'src/plc/oipS7.generated.ts'],
  ['slmp', 'src/plc/oipSlmp.generated.ts'],
  ['robot', 'src/core/oipRobot.generated.ts'],
  ['recording', 'src/core/oipRecording.generated.ts'],
  ['signals', 'src/core/oipSignals.generated.ts'],
  ['script', 'src/core/oipScript.generated.ts'],
  ['components', 'src/core/oipComponents.generated.ts'],
  ['drawing', 'src/core/oipDrawing.generated.ts'],
  ['cargo-geometry', 'src/core/oipCargoGeometry.generated.ts'],
  ['guided-layout', 'src/sim/oipGuidedLayout.generated.ts'],
  ['observations', 'src/core/oipObservations.generated.ts'],
  ['flow', 'src/core/oipFlow.generated.ts'],
  ['part-geometry', 'src/core/oipPartGeometry.generated.ts'],
  ['scene-mesh', 'src/render/scene/oipSceneMesh.generated.ts'],
  ['model-import', 'src/core/oipModelImport.generated.ts'],
  ['plc-exchange', 'src/plc/oipPlcExchange.generated.js'],
]
const independent = name => standalone.some(([crate]) => crate === name)
// Cargo gives a crate that is also a cdylib the same file name in every build. Two workspaces that build
// oip-runtime with different features would link each other's copy, so each has a folder of its own.
export const targetDir = name => independent(name) || name === 'compiler' || name === 'world' ? 'target/' + name : 'target'
// Core Wasm modules ship as separate .wasm assets instead of inline base64 in eager JS.
const wasmAssets = new Set([
  'runtime', 'motion', 'axis', 'robot', 'recording', 'signals',
  'components', 'drawing', 'cargo-geometry', 'observations', 'flow', 'part-geometry',
])
const bin = resolve(homedir(), '.cargo/bin', process.platform === 'win32' ? 'cargo.exe' : 'cargo')
export const cargoBin = existsSync(bin) ? bin : 'cargo'
const cmd = process.argv[2]
const target = 'wasm32-unknown-unknown'
// Set one stack size per build. Cargo appends target rustflags after rustc arguments,
// so a workspace default would override a larger stack requested by the final crate.
function wasmOptions(name) {
  const stack = name === 'renderer' || name === 'world' ? 1024 * 1024 : ['contact', 'compiler', 'script', 'components', 'model-import', 'plc-exchange'].includes(name) ? 512 * 1024 : 32 * 1024
  const options = ['-C', 'link-arg=-zstack-size=' + stack]
  if (name === 'contact' || name === 'world') options.push('-C', 'target-feature=+simd128')
  return options
}
// Keep machine-specific paths out of checked-in Wasm panic strings without putting them in sourceHash.
function wasmFlags(name) {
  const home = homedir()
  const remaps = [
    [home, '/home'],
    [process.env.CARGO_HOME || resolve(home, '.cargo'), '/cargo'],
    [process.env.RUSTUP_HOME || resolve(home, '.rustup'), '/rustup'],
    [root, '/oip'],
  ].flatMap(([from, to]) => ['--remap-path-prefix=' + from + '=' + to])
  return ['--config', 'target.' + target + '.rustflags=' + JSON.stringify([...wasmOptions(name), ...remaps])]
}
export function cargo(command, ...args) {
  const run = spawnSync(cargoBin, [command, '--locked', ...args], { cwd: dir, stdio: 'inherit' })
  if (run.error) throw run.error
  if (run.status !== 0) process.exit(run.status ?? 1)
}
export function sourceHash(name, bytes, extra = []) {
  const hash = createHash('sha256')
  hash.update(JSON.stringify(wasmOptions(name)))
  // The linked world uses local crates from several independent workspaces.
  // Read its lockfile so changes to a transitive Rust input invalidate the Wasm.
  const crates = name === 'world'
    ? [...readFileSync(resolve(dir, 'world/Cargo.lock'), 'utf8').matchAll(/^name = "oip-([^"]+)"/gm)].map(m => m[1])
    : name === 'contact' ? [name, 'guided', 'rigid', 'motion'] : name === 'renderer' || name === 'robot' ? [name, 'motion'] : name === 'compiler' ? ['plc-host', 'plc-compiler', 'runtime'] : name === 'script' ? [name, 'drawing'] : [name]
  if (name === 'plc-text' || name === 'plc-exchange') crates.push('plc-compiler')
  const sources = crates.flatMap(crate => [
    crate + '/Cargo.toml',
    ...readdirSync(resolve(dir, crate, 'src'), { recursive: true })
      .filter(file => /\.(rs|wgsl|st)$/.test(file)).map(file => crate + '/src/' + file.replaceAll('\\', '/')).sort(),
  ])
  if (name === 'components') sources.push('script/src/components/schema.rs')
  const workspace = name === 'compiler' ? ['plc-host/Cargo.lock']
    : independent(name) || name === 'world' ? [name + '/Cargo.lock'] : ['Cargo.toml', 'Cargo.lock']
  for (const path of [...workspace, ...sources, ...extra]) {
    hash.update(readFileSync(resolve(dir, path), 'utf8').replace(/\r\n/g, '\n'))
  }
  return hash.update(bytes).digest('hex')
}
// Keep the worker's dispatch table in sync with both Rust targets.
function runtimeBindings() {
  const source = readFileSync(resolve(dir, 'runtime/src/lib.rs'), 'utf8')
  return ['Phase', 'Command', 'Outcome'].map(name => {
    const body = source.split('pub enum ' + name + ' {')[1].split('}')[0]
    const entries = [...body.matchAll(/(\w+) = (\d+),/g)].map(([, key, value]) => key + ': ' + value)
    if (!entries.length) throw Error('Missing runtime values for ' + name)
    return 'export const ' + name + ' = { ' + entries.join(', ') + ' } as const\n'
  }).join('')
}
// Event controls need the thresholds without starting a tracker on the page.
function flowBindings() {
  const source = readFileSync(resolve(dir, 'flow/src/lib.rs'), 'utf8')
  return [...source.matchAll(/^pub const ([A-Z_]+): (?:f64|usize) = ([\d.]+);/gm)]
    .map(([, key, value]) => 'export const ' + key + ' = ' + Number(value) + '\n').join('')
}
function emit(name, output) {
  const file = resolve(root, output)
  const checking = ['--verify-source','--check','--test'].includes(cmd)
  const current = checking ? readFileSync(file, 'utf8').replace(/\r\n/g, '\n') : ''
  const camel = name.replace(/-([a-z])/g, (_, c) => c.toUpperCase())
  const asset = wasmAssets.has(name)
  const wasmFile = asset ? resolve(dir, name, 'web', basename(output, '.generated.ts') + '.wasm') : ''
  // The page and workers lower top-level constants differently. A function gives
  // the lazy compiler chunk identical contents and a shared cache key.
  const getter = name === 'script' || name === 'model-import' || name === 'plc-exchange'
  const binding = getter ? 'export function ' + camel + 'Bytes() { return '
    : 'export const ' + camel + 'Bytes = '
  const bytes = cmd === '--verify-source'
    ? (asset ? readFileSync(wasmFile) : Buffer.from(current.split(binding + "'")[1]?.split("'")[0] ?? '', 'base64'))
    : readFileSync(resolve(dir, targetDir(name), target, 'release/oip_' + (name === 'compiler' ? 'plc_host' : name.replaceAll('-', '_')) + '.wasm'))
  if (!WebAssembly.validate(bytes)) throw Error('Run npm run build-engine to refresh ' + name)
  const module = new WebAssembly.Module(bytes)
  const imports = WebAssembly.Module.imports(module).map(i => i.module + '.' + i.name).sort()
  const expected = name === 'runtime' ? 'env.now,env.phase,env.plc_tick'
    : name === 'recording' ? 'replay.checkpoint,replay.difference,replay.input,replay.probe,replay.tick,replay.world'
    : name === 'guided-layout' ? 'motion.cos,motion.sin'
    : name === 'drawing' ? 'motion.atan2,motion.cos,motion.sin'
    : name === 'part-geometry' ? 'motion.atan2,motion.cos,motion.sin,motion.tan'
    : name === 'cargo-geometry' ? 'contact.hit,contact.overlaps,contact.read_bounds,contact.touching'
    : name === 'compiler' ? 'controller.apply_forces,controller.capture_motion,controller.create,controller.dispose,controller.forces,controller.install,controller.install_held,controller.motion_active,controller.read_mem,controller.release,controller.reset_motion,controller.restore_motion,controller.set_holding,controller.trap,controller.write_mem' : ''
  if (imports.join() !== expected) throw Error(name + ' has unexpected imports: ' + imports.join())
  const result = asset
    ? '// Generated by npm run build-engine. Edit engine/' + name + '/src instead.\n' +
      'import wasmUrl from \'../../engine/' + name + '/web/' + basename(wasmFile) + '?url\'\n' +
      'export const sourceHash = \'' + sourceHash(name, bytes) + '\'\n' +
      (name === 'runtime' ? runtimeBindings() : name === 'flow' ? flowBindings() : '') +
      'export const ' + camel + 'WasmUrl: string = wasmUrl\n'
    : '// Generated by npm run build-engine. Edit engine/' + name + '/src instead.\n' +
      'export const sourceHash = \'' + sourceHash(name, bytes) + '\'\n' +
      (name === 'runtime' ? runtimeBindings() : name === 'flow' ? flowBindings() : '') +
      binding + "'" + bytes.toString('base64') + "'" + (getter ? ' }' : '') + '\n'
  if (checking) {
    if (current !== result || (asset && (!existsSync(wasmFile) || !bytes.equals(readFileSync(wasmFile)))))
      throw Error('Run npm run build-engine to refresh ' + name)
  } else {
    if (asset) {
      mkdirSync(dirname(wasmFile), { recursive: true })
      writeFileSync(wasmFile, bytes)
    }
    writeFileSync(file, result)
  }
  console.log('OIP', name, bytes.length, 'bytes')
}
export function buildWasm(name, profile, flags = []) {
  cargo('build', '--lib', '--profile', profile, '--target', target, '-p', 'oip-' + name, ...wasmFlags(name), ...flags)
  return resolve(dir, 'target', target, profile, 'oip_' + name + '.wasm')
}

export function contacts(mode = cmd) {
  const file = resolve(root, 'engine/contact/web/oipContact.wasm')
  const hash = resolve(root, 'engine/contact/wasm.sha256')
  const checking = ['--verify-source', '--check', '--test'].includes(mode)
  const bytes = readFileSync(mode === '--verify-source' ? file : buildWasm('contact', 'release'))
  const mod = new WebAssembly.Module(bytes)
  if (WebAssembly.Module.imports(mod).length || !WebAssembly.Module.exports(mod).some(e => e.name === 'solver_work'))
    throw Error('Expected the standalone industrial solver')
  const digest = sourceHash('contact', bytes)
  if (checking) {
    if (digest !== readFileSync(hash, 'utf8').trim() || !bytes.equals(readFileSync(file)))
      throw Error('Run npm run build-engine to refresh contacts')
  } else {
    writeFileSync(file, bytes)
    writeFileSync(hash, digest + '\n')
  }
  console.log('OIP contact', bytes.length, 'bytes')
}

function world() {
  const file = resolve(dir, 'world/web/oipWorld.wasm')
  const hash = resolve(dir, 'world/wasm.sha256')
  const checking = ['--verify-source', '--check', '--test'].includes(cmd)
  if (cmd !== '--verify-source') {
    // This link can take minutes. Never stamp the old binary with the digest
    // of a dependency that changed while Cargo was running.
    const before = sourceHash('world', '')
    cargo('rustc', '--manifest-path', 'world/Cargo.toml', '--lib', '--crate-type', 'cdylib',
      '--release', '--target', target, '--target-dir', targetDir('world'), ...wasmFlags('world'))
    if (before !== sourceHash('world', '')) throw Error('World sources changed during the build. Run npm run build-engine -- --world again.')
    buildRustLicenses('world', cargoBin, checking)
  }
  const bytes = readFileSync(cmd === '--verify-source' ? file : resolve(dir, targetDir('world'), target, 'release/oip_world.wasm'))
  const mod = new WebAssembly.Module(bytes)
  const imports = WebAssembly.Module.imports(mod)
  const outputs = new Set(WebAssembly.Module.exports(mod).map(e => e.name))
  if (imports.some(i => !['world', 'controller', 'motion'].includes(i.module)) ||
    ['world_reserve', 'world_catalog', 'world_command', 'world_pump', 'world_refresh', 'world_project', 'world_instance_step', 'world_instance_motion'].some(name => !outputs.has(name)))
    throw Error('Unexpected world module interface')
  const digest = sourceHash('world', bytes)
  if (checking) {
    if (digest !== readFileSync(hash, 'utf8').trim() || !bytes.equals(readFileSync(file)))
      throw Error('Run npm run build-engine -- --world to refresh the world module')
  } else {
    mkdirSync(resolve(dir, 'world/web'), { recursive: true })
    writeFileSync(file, bytes)
    writeFileSync(hash, digest + '\n')
  }
  console.log('OIP world', bytes.length, 'bytes')
}

function main() {
  if (cmd === '--world') return world()
  if (cmd === '--contact') return contacts()
  for (const [name, file] of standalone) {
    if (cmd && !['--check', '--test', '--verify-source', '--' + name].includes(cmd)) continue
    const args = ['--manifest-path', name + '/Cargo.toml', '--target-dir', targetDir(name)]
    if (cmd === '--test') cargo('test', '--release', ...args)
    if (cmd !== '--verify-source') cargo('build', '--lib', '--release', '--target', target, ...wasmFlags(name), ...args)
    emit(name, file)
    if (['axis', 'recording', 'components', 'plc-text'].includes(name) && cmd !== '--verify-source')
      buildRustLicenses(name, cargoBin, cmd === '--check' || cmd === '--test')
    if (cmd === '--' + name) return
  }
  const selected = modules.find(([name]) => cmd === '--' + name)
  if (selected) {
    buildWasm(selected[0], 'release')
    emit(...selected)
    return
  }
  const compiler = ['--manifest-path', 'plc-host/Cargo.toml', '--target-dir', targetDir('compiler')]
  if (cmd === '--test') {
    cargo('test', '--release', '--manifest-path', 'plc-compiler/Cargo.toml', '--target-dir', targetDir('compiler'))
    cargo('test', '--release', ...compiler)
  }
  if (cmd !== '--verify-source') cargo('build', '--lib', '--release', '--target', target, ...wasmFlags('compiler'), ...compiler)
  emit('compiler', 'src/plc/oipCompiler.generated.ts')
  if (cmd === '--compiler') return
  if (cmd === '--test') {
    cargo('test', '--release')
    cargo('build', '--release', '--bin', 'oip-replay')
    cargo('build', '--release', '-p', 'oip-contact', '--example', 'contact_trace')
  }
  if (cmd !== '--verify-source') cargo('build', '--lib', '--release', '--target', target,
    ...wasmFlags('inline'), ...modules.flatMap(([name]) => ['-p', 'oip-' + name]))
  for (const [name, file] of modules) emit(name, file)
  contacts()
  world()
  if (cmd !== '--verify-source') buildRustLicenses('physics', cargoBin, cmd === '--check' || cmd === '--test')
  if (cmd === '--test') {
    // The inline Wasm import can retain the previous binary across rebuilds.
    const result = spawnSync(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', '--no-fsModuleCache', '--config',
      'scripts/verify-engine/vitest.config.mjs', '--silent=false', 'scripts/verify-engine/kernel.test.ts',
      'scripts/verify-engine/guided.test.ts', 'scripts/verify-engine/interactive.test.ts', 'scripts/verify-engine/playWorker.test.ts', 'scripts/verify-engine/nativeContact.test.ts'], {
      cwd: root, stdio: 'inherit', env: { ...process.env, OIP_KERNEL_NATIVE: '1' },
    })
    if (result.error) throw result.error
    if (result.status !== 0) process.exit(result.status ?? 1)
  }
}
if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) main()
