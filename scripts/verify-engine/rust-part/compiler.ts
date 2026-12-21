import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { linkLeaf } from './leaf'

const exec = promisify(execFile)
const binary = process.platform === 'win32' ? 'rustc.exe' : 'rustc'
const proxy = join(homedir(), '.cargo', 'bin', binary)
export type Build = 'linked' | 'incremental' | 'leaf'

export interface Blade {
  version(): number
  command(latched: number, pressed: number, driven: number, high: number): number
  advance(progress: number, active: number, dt: number): number
  height(progress: number, raise: number, pressure: number): number
}

function load(bytes: Uint8Array<ArrayBuffer>) {
  const mod = new WebAssembly.Module(bytes)
  if (WebAssembly.Module.imports(mod).length) throw Error('Unexpected part imports')
  const f = new WebAssembly.Instance(mod).exports as unknown as Blade
  if (f.version?.() !== 1 || f.command?.length !== 4 || f.advance?.length !== 3 || f.height?.length !== 3)
    throw Error('Incompatible blade interface')
  return f
}

// Resolve the installed toolchain once. Every edit still starts a new compiler process.
export async function compiler() {
  const { stdout } = await exec(process.env.RUSTC || (existsSync(proxy) ? proxy : 'rustc'), ['--print', 'sysroot'], { windowsHide: true })
  const rustc = join(stdout.trim(), 'bin', binary)
  console.log((await exec(rustc, ['--version'], { windowsHide: true })).stdout.trim(), process.platform, process.arch)
  const dir = mkdtempSync(join(tmpdir(), 'oip-blade-'))
  return {
    dispose() { rmSync(dir, { recursive: true, force: true }) },
    async saveScript(source: string) {
      const file = join(dir, 'behavior.oips')
      await writeFile(file, source)
      return readFile(file, 'utf8')
    },
    // The benchmark serializes edits. A failed build or load leaves the live module alone.
    async build(source: string, mode: Build) {
      await writeFile(join(dir, 'blade.rs'), source)
      const options = mode === 'leaf' ? ['--emit=obj'] : mode === 'incremental' ? ['-Cincremental=cache'] : []
      const start = performance.now()
      await exec(rustc, [
        '--edition=2024', '--target=wasm32-unknown-unknown', '--crate-type=cdylib',
        '-Cpanic=abort', '-Copt-level=1', '-Ccodegen-units=1', '-Cstrip=symbols',
        ...options, 'blade.rs', '-o', 'blade.wasm',
      ], { cwd: dir, windowsHide: true })
      const compilerMs = performance.now() - start
      const bytes = await readFile(join(dir, 'blade.wasm'))
      const blade = load(mode === 'leaf' ? linkLeaf(bytes) : bytes)
      return { blade, compilerMs }
    },
  }
}
