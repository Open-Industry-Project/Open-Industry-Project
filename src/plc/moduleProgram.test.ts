import { describe, expect, it } from 'vitest'
import { memoryTable } from '../core/watchTable'
import { aliasesOfProgram, LocalPlcLink, soleInstanceAliases } from './link/plcLink'
import { fixtureModule, fixtureManifest, type FixtureOptions } from './moduleFixture'
import { cappedModule, CONTROLLER_TYPES, CONTROLLER_UNITS, MAX_MODULE_BYTES, moduleDeclarations, moduleHolds, moduleOf, ModuleFault, moduleProgram, readControllerManifest, TEXT_FORMS, type PlcModule } from './moduleProgram'
import { seeded } from './scanEngineOracle'
import { surfaceOf } from './programSurface'
import type { TagValue } from './types'
import { SimController } from './simController'
import { TaskScheduler } from './scanEngine'
import { readFileSync } from 'node:fs'
import { projectModule } from '../core/project/projectModule'
import { sha256HexOfBytes } from '../core/sha256'

const defaultWasm = fixtureModule()
const defaultHash = sha256HexOfBytes(defaultWasm)
const fixtureOf = (o?: FixtureOptions): Record<string, unknown> => fixtureManifest(o ? sha256HexOfBytes(fixtureModule(o)) : defaultHash)
const plc = (o?: FixtureOptions): PlcModule => {
  const wasm = o ? fixtureModule(o) : defaultWasm
  return { hash: JSON.stringify(o ?? {}), wasm, given: {}, manifest: readControllerManifest(fixtureManifest(o ? sha256HexOfBytes(wasm) : defaultHash)) }
}
const manifest = (change: (s: Record<string, unknown>) => void) => () => {
  const s = fixtureOf()
  change(s)
  return readControllerManifest(s)
}
/** the manifest with one more variable */
const withVar = (v: object) => manifest((s) => (s.variables = [...(s.variables as object[]), { name: 'More', type: 'BOOL', at: 0, ...v }]))

describe('a program compiled outside the app', () => {
  it('scans on the clock it is given and no other', () => {
    const p = moduleProgram(plc())
    for (let i = 0; i < 5; i++) p.scanTask(0, 0.01)
    expect(p.get('L1.Count')).toBe(5)
    expect(p.get('L1.At')).toBe(50) // milliseconds, as the app holds a TIME
    expect(p.get('l1.count')).toBe(5)
  })

  it('binds by the parts wiring, by bare name, and by address', () => {
    const declared = new LocalPlcLink(moduleProgram(plc()))
    const link = declared.withBindings({ inputs: ['Eye'], outputs: ['Run'] })
    expect(link.inputs).toEqual(['%IX0.3', 'Eye'])
    expect(link.outputs).toEqual(['%QX0.2', 'Run'])
    expect(link.step({ Eye: true, '%IX0.3': true }, 0.01)).toEqual({ '%QX0.2': true, Run: true })
    expect(link.step({ Eye: false, '%IX0.3': true }, 0.01)).toEqual({ '%QX0.2': true, Run: false })
    expect(link.step({ '%IX0.3': false }, 0.01)).toEqual({ '%QX0.2': false, Run: false })
  })

  it('holds a force against what the program writes', () => {
    const link = new LocalPlcLink(moduleProgram(plc()), { inputs: ['Eye'], outputs: ['Run'] })
    link.setForces({ Run: true })
    expect(link.step({ Eye: false }, 0.01).Run).toBe(true)
    link.setForces({})
    expect(link.step({ Eye: false }, 0.01).Run).toBe(false)
  })

  it('restarts as it was compiled, and the watch copy follows it', () => {
    const p = moduleProgram(plc())
    const plan = p.watchPlan!()!
    for (let i = 0; i < 7; i++) p.scanTask(0, 0.01)
    plan.refresh!()
    expect({ ...p.watch }).toMatchObject({ 'L1.Count': 7, 'L1.At': 70, 'L1.Wide': 70_000_000 })
    const table = memoryTable(plan.layout, plan.memory)
    for (const [k, v] of Object.entries(p.watch)) expect(table[k]).toBe(v)
    p.restart!()
    plan.refresh!()
    expect(p.get('L1.Count')).toBe(0)
    expect(memoryTable(plan.layout, plan.memory)['L1.Count']).toBe(0)
    p.scanTask(0, 0.01)
    expect(p.get('L1.At')).toBe(10)
  })

  it('reads the module after the last scan through a tag reader', () => {
    const link = new LocalPlcLink(moduleProgram(plc()))
    const read = link.tagReader(['L1.Count', 'Count'])!
    link.stepTask(0, {}, 0.01)
    expect(read()).toEqual([1, 1])
    link.stepTask(0, {}, 0.01)
    expect(read()).toEqual([2, 2])
  })

  it('writes a 64-bit value exactly, and leaves one it cannot read alone', () => {
    const p = moduleProgram(plc())
    p.setInput('L1.Wide', '9007199254740993')
    expect(p.get('L1.Wide')).toBe('9007199254740993')
    p.setInput('L1.Wide', 'x')
    p.setInput('L1.Wide', NaN)
    expect(p.get('L1.Wide')).toBe('9007199254740993')
  })

  it('stops on a fault and stays stopped until it restarts', () => {
    const p = moduleProgram(plc())
    p.setInput('L1.Mode', 2)
    expect(() => p.scanTask(0, 0.01)).toThrow(/division by zero at line\.st:7/)
    p.setInput('L1.Mode', 0)
    expect(() => p.scanTask(0, 0.01)).toThrow(ModuleFault)
    p.restart!()
    p.scanTask(0, 0.01)
    expect(p.get('L1.Count')).toBe(1)
  })

  it('reports a trap as a fault', () => {
    const p = moduleProgram(plc())
    p.setInput('L1.Mode', 4)
    expect(() => p.scanTask(0, 0.01)).toThrow(/the program stopped: unreachable/)
  })
})

describe('a module built on WASI', () => {
  it('runs, with ENOSYS for what WASI has no fixed answer for', () => {
    const p = moduleProgram(plc({ imports: 'path_open', importFrom: 'wasi_snapshot_preview1' }))
    p.setInput('L1.Mode', 5)
    p.scanTask(0, 0.01)
    p.scanTask(0, 0.01)
    expect(p.get('L1.Count')).toBe(2)
  })

  it('is set up by its _initialize before oip_init, on every start', () => {
    const p = moduleProgram(plc({ initialize: true }))
    expect(p.get('L1.Count')).toBe(100)
    p.scanTask(0, 0.01)
    p.restart!()
    expect(p.get('L1.Count')).toBe(100)
  })

  it('faults when it ends itself, until it restarts', () => {
    const p = moduleProgram(plc({ imports: 'proc_exit', importFrom: 'wasi_snapshot_preview1' }))
    p.setInput('L1.Mode', 5)
    expect(() => p.scanTask(0, 0.01)).toThrow(/the program ended with exit code 0/)
    p.setInput('L1.Mode', 0)
    expect(() => p.scanTask(0, 0.01)).toThrow(ModuleFault)
    p.restart!()
    p.scanTask(0, 0.01)
    expect(p.get('L1.Count')).toBe(1)
  })

  it('is refused another system interface', () => {
    expect(() => moduleProgram(plc({ imports: 'fd_write', importFrom: 'wasi_unstable' }))).toThrow(/imports wasi_unstable\.fd_write/)
  })
})

describe('what a module may not do', () => {
  it('grow its memory, whether or not it declared a most', () => {
    for (const memoryFlags of [0, 1]) {
      const p = moduleProgram(plc({ memoryFlags }))
      p.setInput('L1.Mode', 3)
      p.scanTask(0, 0.01)
      expect(p.get('L1.Grown')).toBe(-1)
    }
    // the same module uncapped does grow, so the check above can fail
    const oip = { now_ns: () => 0n, fault: () => {} }
    const ex = new WebAssembly.Instance(new WebAssembly.Module(fixtureModule()), { oip }).exports as { memory: WebAssembly.Memory; oip_run_task(i: number): void }
    new DataView(ex.memory.buffer).setInt32(2048 + 16, 3, true)
    ex.oip_run_task(0)
    expect(ex.memory.buffer.byteLength).toBe(2 * 65536)
  })

  it('run on any memory but the 64 MB every module is given, whatever it asks for', () => {
    for (const memoryFlags of [0, 1]) {
      const ex = new WebAssembly.Instance(new WebAssembly.Module(cappedModule(fixtureModule({ memoryFlags }))), { oip: { now_ns: () => 0n, fault: () => {} } }).exports as { memory: WebAssembly.Memory }
      expect(ex.memory.buffer.byteLength).toBe(MAX_MODULE_BYTES)
    }
  })

  it('start with too much memory, share it, or bring types outside it', () => {
    expect(() => moduleProgram(plc({ pages: MAX_MODULE_BYTES / 65536 + 1 }))).toThrow(/65 MB of memory/)
    expect(() => moduleProgram(plc({ memoryFlags: 3 }))).toThrow(/shared/)
    expect(() => moduleProgram(plc({ gcType: true }))).toThrow(/type this app does not run/)
  })

  it('import anything else', () => {
    expect(() => moduleProgram(plc({ imports: 'steal' }))).toThrow(/imports oip\.steal/)
    expect(() => moduleProgram(plc({ imports: 'toString' }))).toThrow(/imports oip\.toString/)
    // a name the app provides, asked of another module
    expect(() => moduleProgram(plc({ imports: 'now_ns', importFrom: 'env' }))).toThrow(/imports env\.now_ns/)
  })

  it('be of another interface version, or go with another manifest', () => {
    expect(() => moduleProgram(plc({ version: 2 }))).toThrow(/interface version 2/)
    expect(manifest((s) => (s.oip = 2))).toThrow(/interface version 2/)
    expect(manifest((s) => delete s.oip)).toThrow(/interface version undefined/)
    expect(() => moduleOf(projectModule('a', fixtureModule(), fixtureOf({ pages: 2 })))).toThrow(/of another module/)
    expect(moduleOf(projectModule('a', fixtureModule(), fixtureOf())).manifest.tasks).toHaveLength(1)
    expect(manifest((s) => (s.module = 'x'))).toThrow(/which module it describes/)
  })

  it('have a variable outside its memory, or where its type cannot be', () => {
    const at = (n: number, type = 'DINT'): (() => unknown) => () => moduleProgram({ ...plc(), manifest: withVar({ at: n, type })() })
    expect(at(65532)).not.toThrow()
    expect(at(65533)).toThrow(/outside the module's memory/)
    expect(at(65536)).toThrow(/outside the module's memory/)
    expect(at(2 ** 52)).toThrow(/outside the module's memory/)
    expect(at(4, 'LREAL')).toThrow(/outside the module's memory/)
    for (const bad of [-1, 1.5, NaN, Infinity, '8', null, 2 ** 60]) expect(withVar({ at: bad }), String(bad)).toThrow(/cannot be read/)
  })

  it('describe itself in words the interface does not have', () => {
    expect(withVar({})).not.toThrow()
    expect(withVar({ type: 'BOOLEAN' })).toThrow(/type the interface does not have/)
    expect(withVar({ type: 'constructor' })).toThrow(/type the interface does not have/)
    expect(withVar({ dir: 'both' })).toThrow(/direction/)
    expect(withVar({ bit: 8 })).toThrow(/bit/)
    expect(withVar({ bit: 0, type: 'DINT' })).toThrow(/bit/)
    expect(withVar({ address: 'IX0.0' })).toThrow(/address/)
    expect(withVar({ name: 'l1.EYE' })).toThrow(/two variables called l1\.EYE/)
    expect(withVar({ address: '%ix0.3' })).toThrow(/address/)
    expect(withVar({ address: '%IX0.3' })).toThrow(/two variables called %IX0\.3/)
    expect(withVar({ name: '' })).toThrow(/cannot be read/)
    expect(manifest((s) => (s.tasks = []))).toThrow(/lists no tasks/)
    expect(manifest((s) => (s.tasks = [{ name: 'F', intervalNs: 10, programs: ['A.B'] }]))).toThrow(/programs cannot be read/)
    for (const v of [null, 1, 'x', []]) expect(() => readControllerManifest(v)).toThrow(/is not an object/)
  })

  it('be cut short, at any byte', () => {
    const whole = defaultWasm
    const base = plc()
    const baseManifest = fixtureOf()
    const runs: number[] = []
    for (let n = 0; n < whole.length; n++) {
      const cut = whole.slice(0, n) as Uint8Array<ArrayBuffer>
      // what a project opens: the manifest says which bytes it is of
      expect(() => moduleOf(projectModule('cut', cut, baseManifest)), `cut at ${n}`).toThrow()
      try {
        moduleProgram({ ...base, wasm: cut })
        runs.push(n)
      } catch {
        // refused by what is in it
      }
    }
    // without the hash, one cut is a module that runs: the one before its last section, its text
    expect(runs).toHaveLength(1)
  })

  it('be given a function by a name that means two things', () => {
    // each function the app provides is its own: a message is `print`, so `log` is the logarithm
    for (const name of ['print', 'log', 'logf', 'now_ns', 'fault', 'powf']) expect(() => moduleProgram(plc({ imports: name })), name).not.toThrow(/does not provide/)
    for (const name of ['message', 'printf', 'now_nsf', 'faultf']) expect(() => moduleProgram(plc({ imports: name })), name).toThrow(/does not provide/)
  })

  it('run tasks this app does not schedule', () => {
    const task = (change: object): (() => unknown) => manifest((s) => (s.tasks = [{ ...(s.tasks as object[])[0], ...change }]))
    expect(task({ kind: 'continuous', intervalNs: undefined })).toThrow(/of a kind the interface does not have/)
    expect(task({ kind: 'cyclic' })).toThrow(/of a kind the interface does not have \(Fast, "cyclic"\)/)
    expect(task({ kind: 'event' })).toThrow(/trigger cannot be read/)
    expect(task({ trigger: 'L1.Eye' })).toThrow(/trigger cannot be read/)
    expect(task({ kind: 'event', trigger: 'L1.Count' })).toThrow(/no BOOL it lists \(Fast, L1\.Count\)/)
    expect(task({ kind: 'event', trigger: 'L1.Nope' })).toThrow(/no BOOL it lists/)
    expect(task({ kind: 'event', trigger: '%ix0.3' })).not.toThrow()
    expect(task({ kind: 'step', intervalNs: undefined })).not.toThrow()
    expect(task({ intervalNs: 0 })).toThrow(/no interval/)
    expect(task({ kind: undefined })).not.toThrow()
    expect(manifest((s) => (s.variables = 1))).toThrow(/lists no tasks or variables/)
  })
})

describe('what a manifest says beyond where a variable is', () => {
  it('a declared direction binds with no wiring, and a constant is never written', () => {
    const m = withVar({ name: 'L1.Go', at: 2048, dir: 'in' })
    const p = moduleProgram({ ...plc(), manifest: m() })
    expect(p.inputs).toContain('L1.Go')
    expect(p.bindable).not.toContain('L1.Go')
    const k = moduleProgram({ ...plc(), manifest: withVar({ name: 'K', at: 2064, type: 'DINT', constant: true })() })
    k.setInput('K', 9)
    k.port('K').set(9)
    expect(k.get('K')).toBe(0)
    expect(k.port('K').cell?.writes).toBe(false)
    expect(k.varInfo('K')?.constant).toBe(true)
    expect(k.bindable).not.toContain('K')
  })

  it('is what the published schema says', () => {
    const schema = JSON.parse(readFileSync(new URL('../../docs/controller-module.schema.json', import.meta.url), 'utf8')) as { properties: { oip: { const: number } }; required: string[]; $defs: { variable: { properties: Record<string, { enum?: string[] }>; required: string[] }; task: { properties: Record<string, unknown>; required: string[] } } }
    expect(schema.properties.oip.const).toBe(1)
    expect([...schema.$defs.variable.properties.type!.enum!].sort()).toEqual([...CONTROLLER_TYPES].sort())
    expect(Object.keys(schema.$defs.variable.properties).sort()).toEqual(['address', 'at', 'bit', 'constant', 'dims', 'dir', 'form', 'hold', 'length', 'name', 'size', 'type', 'unit'])
    expect(schema.$defs.variable.properties.size!.enum).toEqual([4, 8])
    expect(schema.$defs.variable.properties.form!.enum).toEqual(TEXT_FORMS)
    expect([...schema.$defs.variable.properties.unit!.enum!].sort()).toEqual([...CONTROLLER_UNITS].sort())
    // what the schema requires, the reader does
    for (const key of schema.required) expect(manifest((s) => delete s[key]), key).toThrow()
    for (const key of schema.$defs.variable.required) expect(manifest((s) => delete (s.variables as Record<string, unknown>[])[0]![key]), key).toThrow()
    for (const key of schema.$defs.task.required) expect(manifest((s) => delete (s.tasks as Record<string, unknown>[])[0]![key]), key).toThrow()
  })
})

describe('what the page reads of a module', () => {
  it('is what the running one declares, and runs none of it', () => {
    const running = moduleProgram(plc())
    const declared = moduleDeclarations(plc().manifest)
    expect(surfaceOf(declared)).toEqual(surfaceOf(running))
    expect(surfaceOf(declared).wide).toEqual({ 'L1.Wide': 'LINT' })
    // the module that never starts: only its manifest is read
    expect(surfaceOf(moduleDeclarations(plc({ hangInit: true }).manifest))).toEqual(surfaceOf(running))
    expect(() => declared.scan(0.01)).toThrow(/does not run here/)
  })
})

describe('arrays, text and times of a module', () => {
  const plcWith = (...vars: object[]): PlcModule => ({ hash: '{}', wasm: defaultWasm, given: {}, manifest: manifest((s) => (s.variables = [...(s.variables as object[]), ...vars]))() })
  /** every key the watch copy answers, long arrays' elements too, held to the program itself */
  const agrees = (m: PlcModule): void => {
    const p = moduleProgram(m)
    p.scanTask(0, 0.01)
    const plan = p.watchPlan!()!
    const check = (): void => {
      plan.refresh!()
      const table = memoryTable(plan.layout, plan.memory)
      for (const [k, v] of Object.entries(p.memory)) expect(table[k], k).toBe(v)
    }
    check()
    let n = 1
    for (const k of Object.keys(p.memory)) {
      const type = p.memoryTypes[k]!
      const v = type === 'BOOL' ? n % 2 === 0 : type === 'STRING' || type === 'WSTRING' ? String.fromCharCode(65 + (n % 26)) : n % 100
      n++
      p.setInput(k, v)
      if (!p.varInfo(k)!.constant) expect(p.get(k), k).toBe(v)
    }
    check()
  }

  it('finds every element where it is, listed or by name, of every type', () => {
    let at = 4096
    const vars = CONTROLLER_TYPES.map((type, i) => {
      at = Math.ceil(at / 8) * 8
      const v = { name: `A${i}`, type, at, dims: [{ lo: -1, hi: 1 }, { lo: 2, hi: 3 }], ...(/STRING/.test(type) ? { length: 5 } : {}) }
      at += 6 * 16
      return v
    })
    agrees(plcWith(...vars))
    let long = 8192
    for (const type of CONTROLLER_TYPES) {
      const v = { name: 'Long', type, at: long, dims: [{ lo: 1, hi: 3 }, { lo: 0, hi: 199 }], ...(/STRING/.test(type) ? { length: 5 } : {}) }
      const m = plcWith(v)
      expect(m.manifest.arrays).toHaveLength(1)
      agrees(m)
      long = 8192
    }
  })

  it('stores the last index fastest', () => {
    for (const [hi, listed] of [[2, true], [599, false]] as const) {
      const p = moduleProgram(plcWith({ name: 'L1.G', type: 'INT', at: 4096, dims: [{ lo: 1, hi: 2 }, { lo: 0, hi }] }, { name: 'Flat', type: 'INT', at: 4096 + 2 * (hi + 1 + 1) }))
      p.setInput('l1.g[2, 1]'.replace(' ', ''), 7)
      expect([p.get('Flat'), p.get('L1.G[2,1]')]).toEqual([7, 7])
      expect(p.bindable.includes('L1.G[2,1]')).toBe(listed)
      for (const bad of ['L1.G[3,0]', 'L1.G[0,0]', 'L1.G[1]', 'L1.G[1,-1]', 'L1.G[1,x]', 'L1.G', 'L1.G[]', `L1.G[1,${hi + 1}]`]) expect(p.get(bad), bad).toBeUndefined()
    }
  })

  it('wires a listed element both ways, under its bare name', () => {
    const m = plcWith({ name: 'L1.Eyes', type: 'BOOL', at: 2048, dims: [{ lo: 1, hi: 2 }] })
    const link = new LocalPlcLink(moduleProgram(m), { inputs: ['Eyes[1]'], outputs: ['Run'] })
    expect(link.step({ 'Eyes[1]': true }, 0.01).Run).toBe(true)
    expect(link.step({ 'Eyes[1]': false }, 0.01).Run).toBe(false)
    link.setForces({ 'Eyes[1]': true })
    expect(link.step({ 'Eyes[1]': false }, 0.01).Run).toBe(true)
  })

  it('refuses bounds, places and lengths that cannot be', () => {
    const arr = (dims: unknown, more: object = {}): (() => unknown) => withVar({ type: 'INT', at: 4096, dims, ...more })
    for (const dims of [[], null, 3, [{ lo: 1 }], [{ lo: 2, hi: 1 }], [{ lo: 0, hi: 1.5 }], [{ lo: 0, hi: 1e6 }], Array(9).fill({ lo: 0, hi: 0 }), [{ lo: 0, hi: 2000 }, { lo: 0, hi: 2000 }]]) expect(arr(dims), JSON.stringify(dims)).toThrow(/bounds cannot be read/)
    expect(arr([{ lo: 0, hi: 1 }], { type: 'BOOL', bit: 1 })).toThrow(/a bit or an address/)
    expect(arr([{ lo: 0, hi: 1 }], { address: '%MW4' })).toThrow(/a bit or an address/)
    expect(manifest((s) => (s.variables = [{ name: 'A', type: 'INT', at: 0, dims: [{ lo: 0, hi: 1 }] }, { name: 'a[1]', type: 'INT', at: 0 }]))).toThrow(/two variables called/)
    for (const length of [undefined, 0, -1, 1.5, 32768, '8']) for (const type of ['STRING', 'WSTRING']) expect(withVar({ type, at: 4096, length }), `${type} ${String(length)}`).toThrow(/how long a text is/)
    const placed = (v: object): (() => unknown) => () => moduleProgram(plcWith(v))
    // the last element, and the last byte of a text, must be in the memory
    for (const hi of [3, 999]) {
      expect(placed({ name: 'A', type: 'INT', at: 65536 - 2 * (hi + 1), dims: [{ lo: 0, hi }] })).not.toThrow()
      expect(placed({ name: 'A', type: 'INT', at: 65536 - 2 * hi, dims: [{ lo: 0, hi }] })).toThrow(/outside/)
    }
    expect(placed({ name: 'S', type: 'STRING', at: 65524, length: 10 })).not.toThrow()
    expect(placed({ name: 'S', type: 'STRING', at: 65524, length: 11 })).toThrow(/outside/)
    expect(placed({ name: 'S', type: 'WSTRING', at: 65524, length: 6 })).toThrow(/outside/)
    expect(placed({ name: 'S', type: 'STRING', at: 4097, length: 4 })).toThrow(/outside/)
  })

  it('does not copy more than it may, and counts what it leaves out', () => {
    const big = (name: string): object => ({ name, type: 'LREAL', at: 0, dims: [{ lo: 0, hi: 499_999 }] })
    const m = manifest((s) => (s.variables = [big('A'), big('B')]))()
    expect([m.arrays.length, m.skipped]).toEqual([2, 0])
    expect(() => manifest((s) => (s.variables = [big('A'), big('B'), big('C')]))()).toThrow(/too many variables/)
    const text = { name: 'T', type: 'STRING', at: 0, length: 32767, dims: [{ lo: 0, hi: 599 }] }
    expect(manifest((s) => (s.variables = [text]))()).toMatchObject({ arrays: [], vars: [], skipped: 1 })
  })

  it('lists only so many elements in all', () => {
    const m = manifest((s) => (s.variables = Array.from({ length: 100 }, (_, i) => ({ name: `V${i}`, type: 'BYTE', at: 0, dims: [{ lo: 0, hi: 511 }] }))))()
    expect(m.vars.length).toBeLessThanOrEqual(50_000)
    expect(m.vars.length + m.arrays.length * 512).toBe(51_200)
  })

  it('cuts a text to its room, between characters, and reads one the module spoiled', () => {
    const p = moduleProgram(plcWith({ name: 'S', type: 'STRING', at: 4096, length: 5 }, { name: 'W', type: 'WSTRING', at: 4112, length: 2 }, { name: 'N', type: 'UINT', at: 4096 }, { name: 'After', type: 'BYTE', at: 4103 }, { name: 'C', type: 'CHAR', at: 4128 }, { name: 'K', type: 'STRING', at: 4200, length: 4, constant: true }))
    p.setInput('S', 'ab\u20ac\u20ac')
    expect(p.get('S')).toBe('ab\u20ac')
    p.setInput('S', '\ufeffa')
    expect(p.get('S')).toBe('\ufeffa')
    p.setInput('S', 'abcdefgh')
    expect([p.get('S'), p.get('N'), p.get('After')]).toEqual(['abcde', 5, 0])
    p.setInput('W', 'xyz')
    expect(p.get('W')).toBe('xy')
    p.setInput('S', 'hello')
    p.setInput('N', 60000)
    expect(p.get('S')).toBe('hello')
    p.setInput('S', 5)
    expect(p.get('N')).toBe(60000)
    p.setInput('C', 'Q')
    p.setInput('C', '\u20ac')
    expect(p.get('C')).toBe('Q')
    p.setInput('K', 'no')
    expect(p.get('K')).toBe('')
    const plan = p.watchPlan!()!
    expect(memoryTable(plan.layout, plan.memory)['S']).toBe('hello')
  })

  it('is not wired to a text or a time, and says what each is', () => {
    const p = moduleProgram(plcWith({ name: 'S', type: 'STRING', at: 4096, length: 8, dir: 'in' }, { name: 'D', type: 'LDT', at: 4112, dir: 'out' }, { name: 'C', type: 'CHAR', at: 4120 }))
    for (const n of ['S', 'D', 'C']) for (const list of [p.inputs, p.outputs, p.bindable]) expect(list).not.toContain(n)
    expect(['S', 'D', 'C', 'L1.At', 'L1.Wide'].map((n) => p.varInfo(n)!.type)).toEqual(['STRING', 'DT', 'STRING', 'TIME', 'LINT'])
    p.setInput('D', 1.5)
    expect(p.get('D')).toBe(1.5)
  })

  it('declares what it runs', () => {
    const m = plcWith({ name: 'L1.V', type: 'REAL', at: 4096, dims: [{ lo: 0, hi: 9 }] }, { name: 'Big', type: 'REAL', at: 8192, dims: [{ lo: 0, hi: 999 }] }, { name: 'S', type: 'STRING', at: 4200, length: 8 })
    expect(surfaceOf(moduleDeclarations(m.manifest))).toEqual(surfaceOf(moduleProgram(m)))
    expect(moduleDeclarations(m.manifest).get('S')).toBe('')
    expect(moduleDeclarations(m.manifest).memoryTypes['Big[999]']).toBe('REAL')
  })
})

describe('what is copied and found in one go', () => {
  const plcWith = (...vars: object[]): PlcModule => ({ hash: '{}', wasm: defaultWasm, given: {}, manifest: manifest((s) => (s.variables = [...(s.variables as object[]), ...vars]))() })
  const same = (p: ReturnType<typeof moduleProgram>): void => {
    const plan = p.watchPlan!()!
    plan.refresh!()
    const table = memoryTable(plan.layout, plan.memory)
    for (const [k, v] of Object.entries(p.memory)) expect(table[k], k).toBe(v)
  }

  it('copies neighbours together and nothing that is not one', () => {
    // each is one step from being the next of the one before: another type, a gap, a step back, a bit, a longer text
    const p = moduleProgram(
      plcWith(
        ...[['a', 4096], ['b', 4098], ['c', 4100], ['d', 4104], ['e', 4102], ['f', 4102]].map(([name, at]) => ({ name, at, type: 'INT' })),
        { name: 'u', type: 'UINT', at: 4104 }, { name: 'b0', type: 'BOOL', at: 4110, bit: 0 }, { name: 'b1', type: 'BOOL', at: 4110, bit: 1 }, { name: 'y0', type: 'BOOL', at: 4111 }, { name: 'y1', type: 'BOOL', at: 4112 },
        { name: 's0', type: 'STRING', at: 4200, length: 4 }, { name: 's1', type: 'STRING', at: 4206, length: 4 }, { name: 's2', type: 'STRING', at: 4212, length: 6 }, { name: 'r', type: 'REAL', at: 4300 }, { name: 'l', type: 'LINT', at: 4304 },
        { name: 'arrA', type: 'INT', at: 4400, dims: [{ lo: 0, hi: 9 }] }, { name: 'arrB', type: 'INT', at: 4420, dims: [{ lo: 0, hi: 600 }] }, { name: 'arrC', type: 'INT', at: 5622, dims: [{ lo: 0, hi: 599 }] }, { name: 'arrD', type: 'INT', at: 6822, dims: [{ lo: 0, hi: 599 }] },
        { name: 'p', type: 'BYTE', at: 5000 }, { name: 'q', type: 'INT', at: 5002 }, { name: 'z0', type: 'BOOL', at: 5200, bit: 0 }, { name: 'z1', type: 'BOOL', at: 5201, bit: 0 },
        { name: 'bytes', type: 'BYTE', at: 4096, dims: [{ lo: 0, hi: 4000 }] },
      ),
    )
    const rand = seeded(5)
    for (let round = 0; round < 5; round++) {
      for (let i = 0; i <= 4000; i++) p.setInput(`bytes[${i}]`, Math.floor(rand() * 256))
      same(p)
    }
  })

  it('reads a time as the whole integer would be read, at any size', () => {
    const p = moduleProgram(plcWith({ name: 'T', type: 'LDT', at: 4096, dims: [{ lo: 0, hi: 599 }] }, { name: 'w', type: 'DWORD', at: 4096, dims: [{ lo: 0, hi: 1199 }] }))
    const rand = seeded(9)
    const edge = [0, 1, 0xffffffff, 0x80000000, 0x7fffffff, 0x00200000, 0x00200001, 0xffe00000, 0xffdfffff]
    for (let i = 0; i < 1200; i++) p.setInput(`w[${i}]`, i < 2 * edge.length ** 2 ? edge[i % 2 === 0 ? (i >> 1) % edge.length : Math.floor((i >> 1) / edge.length)]! : Math.floor(rand() * 4294967296))
    same(p)
  })

  it('reads a text with every kind of character, whole, cut and spoiled', () => {
    const p = moduleProgram(plcWith({ name: 'S', type: 'STRING', at: 4096, length: 12 }, { name: 'Raw', type: 'BYTE', at: 4096, dims: [{ lo: 0, hi: 13 }] }))
    for (const s of ['', 'a', 'twelve chars', '€uro', 'a€', 'abc\u{1f600}', '\u007f\u0080', '﻿x', 'shorter']) {
      p.setInput('S', s)
      same(p)
    }
    p.setInput('Raw[0]', 1)
    p.setInput('Raw[1]', 0)
    for (let c = 0; c < 256; c++) {
      p.setInput('Raw[2]', c)
      same(p)
    }
    const rand = seeded(3)
    for (let k = 0; k < 400; k++) {
      for (let i = 0; i < 14; i++) p.setInput(`Raw[${i}]`, Math.floor(rand() * (k % 2 ? 256 : 128)))
      p.setInput('Raw[1]', 0)
      same(p)
    }
  })

  it('reads a few for a project test without copying the rest', () => {
    const p = moduleProgram(plcWith({ name: 'L1.Big', type: 'TIME', at: 4096, dims: [{ lo: 0, hi: 999 }] }))
    const plan = p.watchPlan!()!
    let copies = 0
    const refresh = plan.refresh!
    plan.refresh = () => (copies++, refresh())
    const link = new LocalPlcLink(p)
    const read = link.tagReader(['Count', 'L1.Eye', 'Nope', 'L1.Big[3]'])!
    const selected = link.tagReader(['L1.Big[999]', 'Big[999]', 'Big[1000]'], 'trial')!
    p.setInput('L1.Big[999]', 123)
    link.stepTask(0, {}, 0.01)
    // A table lists small arrays. An explicit test index can read a larger one.
    expect([...read()]).toEqual([1, false, undefined, undefined])
    expect([...selected()]).toEqual([123, 123, undefined])
    expect(copies).toBe(0)
  })

  it('finds an element the second time as it did the first, however many there are', () => {
    const p = moduleProgram(plcWith({ name: 'L1.Big', type: 'DINT', at: 4096, dims: [{ lo: 0, hi: 14_999 }] }))
    for (let pass = 0; pass < 2; pass++) for (let i = 0; i < 15_000; i += 7) {
      p.setInput(`l1.big[${i}]`, i + pass)
      expect(p.get(`L1.Big[${i}]`)).toBe(i + pass)
    }
    for (let k = 0; k < 2; k++) expect([p.get('L1.Big[15000]'), p.get('L1.Nope')]).toEqual([undefined, undefined])
  })

  it('answers every alias as the table of all of them does', () => {
    const p = moduleProgram(plcWith({ name: 'L1.V', type: 'INT', at: 4096, dims: [{ lo: 0, hi: 3 }] }, { name: 'L1.T1.Q', type: 'BOOL', at: 4200 }, { name: 'l1.low', type: 'BOOL', at: 4201 }, { name: 'RUN', type: 'BOOL', at: 4202 }, { name: 'Solo', type: 'BOOL', at: 4203 }, { name: 'L1.S', type: 'STRING', at: 4210, length: 4 }, { name: 'Other.X', type: 'BOOL', at: 4204 }, { name: 'COUNT', type: 'STRING', at: 4220, length: 4 }, { name: 'l1.Text', type: 'STRING', at: 4230, length: 4 }))
    const quick = aliasesOfProgram(p)
    // (one of its own for each: asking for some names builds the table of all of them)
    const ask = (name: string): string | undefined => aliasesOfProgram(p).get(name)
    const whole = soleInstanceAliases(p)
    for (const name of [...whole.keys(), ...Object.keys(p.watch), 'Run', 'RUN', 'T1', 'T1.Q', 'V', 'V[9]', 'X', 'nope', '', 'l1.low', 'low', 'Low', 'S', 'Count', 'Text']) expect(ask(name), name).toBe(whole.get(name))
    expect([...quick.keys()].sort()).toEqual([...whole.keys()].sort())
  })
})

describe('one bit of a word', () => {
  const WORDS = ['SINT', 'USINT', 'BYTE', 'INT', 'UINT', 'WORD', 'DINT', 'UDINT', 'DWORD', 'LINT', 'ULINT', 'LWORD']
  const m = manifest((s) => {
    s.variables = [
      ...(s.variables as object[]),
      ...CONTROLLER_TYPES.map((type, i) => ({ name: `V${type}`, type, at: 4096 + i * 16, ...(/STRING/.test(type) ? { length: 4 } : {}) })),
      { name: 'Arr', type: 'INT', at: 8192, dims: [{ lo: 0, hi: 3 }] },
      { name: 'Long', type: 'DINT', at: 12000, dims: [{ lo: 0, hi: 999 }] },
      { name: 'K', type: 'INT', at: 8300, constant: true },
      { name: 'Named', type: 'INT', at: 8304 },
      { name: 'Named.7', type: 'BOOL', at: 8310 },
      { name: 'Out', type: 'WORD', at: 8400, address: '%MW4' },
    ]
  })()
  const rig = () => moduleProgram({ ...plc(), manifest: m })

  it('is set, cleared and read where it is, and leaves the others', () => {
    for (const type of WORDS) {
      const size = /^(U?SINT|BYTE)$/.test(type) ? 8 : /^U?INT$|^WORD$/.test(type) ? 16 : /^(U?DINT|DWORD)$/.test(type) ? 32 : 64
      const p = rig()
      for (let n = 0; n < size; n++) {
        p.setInput(`v${type.toLowerCase()}.${n}`, true)
        const top = n === size - 1 && /^[SDL]?INT$/.test(type)
        expect(BigInt(p.get(`V${type}`) as number | string), `${type}.${n}`).toBe(top ? -(2n ** BigInt(n)) : 2n ** BigInt(n))
        for (let k = 0; k < size; k++) if ((p.get(`V${type}.${k}`) === true) !== (k === n)) expect.fail(`${type}.${k} while ${n} is set`)
        p.setInput(`V${type}.${n}`, false)
        expect(p.get(`V${type}`)).toBe(0)
      }
      expect(p.get(`V${type}.${size}`), type).toBeUndefined()
    }
  })

  it('is one of no other type, of no constant, and gives way to a variable of its name', () => {
    const p = rig()
    for (const type of CONTROLLER_TYPES.filter((t) => !WORDS.includes(t))) expect(p.get(`V${type}.0`), type).toBeUndefined()
    for (const bad of ['VINT.', 'VINT.-1', 'VINT.1.1', 'VINT.016', 'VINT.x', '.1', 'Nope.1', 'Arr.1', 'Arr[9].1', '%MW4.1']) expect(p.get(bad), bad).toBeUndefined()
    p.setInput('K.1', true)
    expect(p.get('K')).toBe(0)
    p.setInput('Named.7', true)
    expect([p.get('Named'), p.get('Named.7')]).toEqual([0, true])
    expect(p.get('VINT.3')).toBe(false)
    expect([p.varInfo('Named.7')?.type, p.varInfo('VINT.3'), p.varInfo('In3')?.type]).toEqual(['BOOL', undefined, 'BOOL'])
    for (const list of [p.inputs, p.outputs, p.bindable, Object.keys(p.watch)]) expect(list.some((n) => n.startsWith('V') && n.includes('.'))).toBe(false)
  })

  it('is written once, and held against the program, in a variable or an element', () => {
    for (const word of ['L1.Grown', 'Arr[2]', 'Long[999]']) {
      const p = rig()
      const link = new LocalPlcLink(p)
      link.force(`${word}.3`, true)
      link.stepTask(0, {}, 0.01)
      expect(p.get(word), word).toBe(8)
    }
    const p = rig()
    const link = new LocalPlcLink(p)
    const bit = (): number => (p.get('L1.Count') as number) & 16
    link.setForces({ 'L1.Count.4': true })
    for (let i = 0; i < 3; i++) link.stepTask(0, {}, 0.01)
    expect(bit()).toBe(16)
    link.setForces({ 'L1.Count.4': false })
    for (let i = 0; i < 40; i++) {
      link.stepTask(0, {}, 0.01)
      expect(bit()).toBe(0)
    }
    link.setForces({})
    for (let i = 0; i < 16; i++) link.stepTask(0, {}, 0.01)
    expect(bit()).toBe(16)
  })
})

describe('memory as a compiler lays it out', () => {
  const plcWith = (...vars: object[]): PlcModule => ({ hash: '{}', wasm: defaultWasm, given: {}, manifest: manifest((s) => (s.variables = [...(s.variables as object[]), ...vars]))() })
  // (the bytes under them are compared through what lies on them)
  const keys = new WeakMap<object, string[]>()
  /** the watch copy holds what the program does, and a write to any of it is read back and shown */
  const same = (p: ReturnType<typeof moduleProgram>): void => {
    const plan = p.watchPlan!()!
    plan.refresh!()
    const table = memoryTable(plan.layout, plan.memory)
    for (const k of keys.get(p) ?? keys.set(p, Object.keys(p.memory).filter((n) => !n.startsWith('raw'))).get(p)!) {
      const v = p.get(k)
      if (!Object.is(table[k], v)) expect.fail(`${k}: shown ${String(table[k])}, is ${String(v)}`)
    }
  }
  const filled = (m: PlcModule, rand = seeded(4)): ReturnType<typeof moduleProgram> => {
    const p = moduleProgram(m)
    const { cells, index } = p.port('rawStart').cell ?? p.port('rawWord[0]').cell!
    for (let i = 0; i < 6000; i++) cells[index + i] = Math.floor(rand() * 4294967296)
    return p
  }
  const raw = { name: 'raw', type: 'BYTE', at: 4096, dims: [{ lo: 0, hi: 63 }] }
  const rawFill = { name: 'rawStart', type: 'DWORD', at: 4096 }
  const words = { name: 'rawWord', type: 'DWORD', at: 4096, dims: [{ lo: 0, hi: 5999 }] }

  it('finds elements as far apart as they say, of every type, listed or long, in one dimension or two', () => {
    for (const type of CONTROLLER_TYPES) {
      const text = /STRING/.test(type)
      const size = text ? 12 : 8
      const len = text ? { length: type === 'STRING' ? 5 : 4 } : {}
      for (const dims of [[{ lo: 0, hi: 5, stride: size * 3 }], [{ lo: 0, hi: 599, stride: size * 2 }], [{ lo: 1, hi: 2, stride: size * 40 }, { lo: 0, hi: 9, stride: size * 3 }], [{ lo: 0, hi: 1, stride: 10_000 }, { lo: 0, hi: 299, stride: size * 2 }], [{ lo: 0, hi: 2, stride: size * 301 }, { lo: 0, hi: 299 }]]) {
        const inner = dims[dims.length - 1]! as { stride?: number }
        const step = inner.stride ?? (type === 'STRING' ? 8 : type === 'WSTRING' ? 10 : 0)
        const indices = step === 0 ? [] : dims.length === 1 ? [[dims[0]!.lo], [dims[0]!.hi]] : [[dims[0]!.lo, 0], [dims[0]!.hi, dims[1]!.hi]]
        const probes = indices.map((index, i) => {
          const at = dims.length === 1 ? (index[0]! - dims[0]!.lo) * step : (index[0]! - dims[0]!.lo) * (dims[0] as { stride: number }).stride + index[1]! * step
          return { probe: `B${i}`, name: `A[${index.join(',')}]`, decl: { name: `B${i}`, type, at: 4096 + at, ...len } }
        })
        const p = filled(plcWith(rawFill, { name: 'A', type, at: 4096, dims, ...len }, ...probes.map((x) => x.decl)))
        same(p)
        for (const { probe, name } of probes) {
          p.setInput(name, type === 'BOOL' ? true : text || type.endsWith('CHAR') ? 'Z' : 7)
          expect(p.get(name), `${type} ${JSON.stringify(dims)} ${name}`).toEqual(p.get(probe))
          same(p)
        }
      }
    }
  })

  it('tells neighbours apart by their distance and their unit, and finds every row of three dimensions', () => {
    const p = filled(
      plcWith(
        words,
        // each starts where the one before would go on
        { name: 'Near', type: 'INT', at: 4096, dims: [{ lo: 0, hi: 3 }] }, { name: 'Far', type: 'INT', at: 4104, dims: [{ lo: 0, hi: 3, stride: 6 }] }, { name: 'Last', type: 'INT', at: 4128 },
        { name: 'Pair', type: 'INT', at: 4200, dims: [{ lo: 0, hi: 0, stride: 6 }] }, { name: 'Next', type: 'INT', at: 4206, dims: [{ lo: 0, hi: 1 }] },
        { name: 'T0', type: 'TIME', at: 4304 }, { name: 'T1', type: 'TIME', at: 4312, unit: 's' }, { name: 'T2', type: 'TIME', at: 4320 },
        { name: 'S0', type: 'STRING', at: 4400, length: 4, form: 'after' }, { name: 'S1', type: 'STRING', at: 4408, length: 4, form: 'length' },
        { name: 'Cube', type: 'INT', at: 5000, dims: [{ lo: 0, hi: 2, stride: 6000 }, { lo: 1, hi: 4, stride: 700 }, { lo: 0, hi: 99, stride: 6 }] },
        { name: 'Packed', type: 'DINT', at: 6000, dims: [{ lo: 0, hi: 2 }, { lo: 1, hi: 4 }, { lo: 0, hi: 99 }] },
      ),
    )
    same(p)
    p.setInput('Cube[2,3,50]', 1234)
    const word = Math.floor((2 * 6000 + 2 * 700 + 50 * 6 + 5000 - 4096) / 4)
    expect(BigInt(p.get(`rawWord[${word}]`) as number) >> (BigInt((5000 - 4096 + 13_700) % 4) * 8n) & 0xffffn).toBe(1234n)
    same(p)
  })

  it('puts the index where the name has it, for a field of an array of structures', () => {
    const field = (name: string, type: string, off: number, hi = 2): object => ({ name: `L1.Pts[].${name}`, type, at: 4096 + off, dims: [{ lo: 1, hi: 2, stride: (hi + 1) * 12 }, { lo: 0, hi, stride: 12 }] })
    const p = filled(plcWith(rawFill, field('X', 'INT', 0), field('Y', 'REAL', 4), field('Z.On', 'BOOL', 10)))
    same(p)
    const q = filled(plcWith(rawFill, field('X', 'INT', 0), field('Z.On', 'BOOL', 10), { name: 'Flat', type: 'INT', at: 4096 + 36 + 12 }))
    q.setInput('l1.pts[2,1].x', 77)
    expect([q.get('Flat'), q.get('L1.Pts[2,1].X')]).toEqual([77, 77])
    for (const bad of ['L1.Pts[].X', 'L1.Pts.X[2,1]', 'L1.Pts[3,0].X', 'L1.Pts[2].X']) expect(q.get(bad), bad).toBeUndefined()
    same(q)
    const many = filled(plcWith(rawFill, field('X', 'INT', 0, 599)))
    expect(many.get('L1.Pts[2,599].X')).not.toBeUndefined()
    same(many)
    const over = manifest((s) => (s.variables = [{ name: 'A[].X', type: 'BYTE', at: 0, dims: [{ lo: 0, hi: 49_999 }] }, { name: 'B[].X', type: 'BYTE', at: 0, dims: [{ lo: 0, hi: 0 }] }]))()
    expect([over.vars.length, over.skipped]).toEqual([50_000, 1])
    for (const v of [{ name: 'A[].X' }, { name: 'A[][]', dims: [{ lo: 0, hi: 1 }] }, { name: 'A[]' }]) expect(withVar(v), JSON.stringify(v)).toThrow(/a name that cannot be read/)
  })

  it('refuses a distance that cannot be, and a last element outside its memory', () => {
    const far = (type: string, stride: unknown, hi = 3): (() => unknown) => () => moduleProgram(plcWith({ name: 'A', type, at: 4096, dims: [{ lo: 0, hi, stride }] }))
    for (const stride of [0, -4, 1.5, '4', NaN, MAX_MODULE_BYTES + 4]) expect(far('DINT', stride), String(stride)).toThrow(/whose distance cannot be/)
    expect(far('DINT', 6)).toThrow(/whose distance cannot be/)
    expect(far('INT', 6)).not.toThrow()
    expect(far('DINT', 20_476)).not.toThrow()
    expect(far('DINT', 20_480)).toThrow(/outside/)
    expect(far('DINT', 4, 15_359)).not.toThrow()
    expect(far('DINT', 4, 15_360)).toThrow(/outside/)
    expect(far('DINT', 64, 1000)).toThrow(/outside/)
  })

  it('keeps a text in each form, whole, cut, empty and spoiled', () => {
    const encoder = new TextEncoder()
    for (const type of ['STRING', 'WSTRING'] as const) for (const form of TEXT_FORMS) for (const length of [1, 4, 5, 12]) {
      const m = plcWith({ ...raw, dims: [{ lo: 0, hi: 63 }] }, { name: 'S', type, at: 4096, length, form }, { name: 'L', type, at: 8192, length, form, dims: [{ lo: 0, hi: 599 }] })
      const p = moduleProgram(m)
      const plan = p.watchPlan!()!
      const table = memoryTable(plan.layout, plan.memory)
      const room = type === 'STRING' ? encoder : null
      for (const s of ['', 'a', 'abcd', 'abcde', 'twelve chars', 'thirteen char', '\u20ac', 'ab\u20ac', '\u{1f600}x']) for (const name of ['S', 'L[599]', 'L[3]']) {
        p.setInput(name, s)
        let fits = ''
        for (const c of type === 'STRING' ? s : s.split('')) {
          if ((room ? room.encode(fits + c).length : (fits + c).length) > length) break
          fits += c
        }
        expect(p.get(name), `${type} ${form} ${length} ${s}`).toBe(fits)
        plan.refresh!()
        expect(table[name], `${type} ${form} ${length} ${s} watch`).toBe(fits)
      }
      same(p)
      const rand = seeded(length)
      for (let k = 0; k < 60; k++) {
        for (let i = 0; i < 30; i++) p.setInput(`raw[${i}]`, Math.floor(rand() * (k % 3 === 0 ? 256 : k % 3 === 1 ? 128 : 3)))
        const shown = p.get('S') as string
        expect(shown.length).toBeLessThanOrEqual(length)
        plan.refresh!()
        expect(table['S']).toBe(shown)
      }
      same(p)
    }
  })

  it('stores each form where the interface says', () => {
    const put = (v: object, s: string): number[] => {
      const p = moduleProgram(plcWith(raw, { name: 'S', ...v }))
      for (let i = 0; i < 20; i++) p.setInput(`raw[${i}]`, 255)
      p.setInput('S', s)
      return Array.from({ length: 10 }, (_, i) => p.get(`raw[${i}]`) as number)
    }
    expect(put({ type: 'STRING', at: 4096, length: 4 }, 'ab')).toEqual([2, 0, 97, 98, 255, 255, 255, 255, 255, 255])
    expect(put({ type: 'STRING', at: 4097, length: 4, form: 'zero' }, 'ab')).toEqual([255, 97, 98, 0, 255, 255, 255, 255, 255, 255])
    expect(put({ type: 'STRING', at: 4096, length: 4, form: 'zero' }, 'abcdef')).toEqual([97, 98, 99, 100, 0, 255, 255, 255, 255, 255])
    expect(put({ type: 'STRING', at: 4096, length: 4, form: 'after' }, 'abcd')).toEqual([97, 98, 99, 100, 0, 255, 4, 0, 255, 255])
    expect(put({ type: 'WSTRING', at: 4096, length: 2, form: 'after' }, 'a')).toEqual([97, 0, 0, 0, 255, 255, 1, 0, 255, 255])
    expect(put({ type: 'WSTRING', at: 4096, length: 2, form: 'zero' }, 'ab')).toEqual([97, 0, 98, 0, 0, 0, 255, 255, 255, 255])
    const at = (v: object): (() => unknown) => () => moduleProgram(plcWith({ name: 'S', type: 'STRING', length: 4, ...v }))
    expect(at({ at: 65531, form: 'zero' })).not.toThrow()
    expect(at({ at: 65532, form: 'zero' })).toThrow(/outside/)
    expect(at({ at: 65528, form: 'after' })).not.toThrow()
    expect(at({ at: 65530, form: 'after' })).toThrow(/outside/)
    expect(at({ at: 4097, form: 'after' })).toThrow(/outside/)
    expect(at({ type: 'WSTRING', at: 4097, form: 'zero' })).toThrow(/outside/)
    for (const form of ['nul', '', 5]) expect(withVar({ type: 'STRING', at: 4096, length: 4, form }), String(form)).toThrow(/text form/)
    expect(withVar({ type: 'INT', at: 4096, form: 'zero' })).toThrow(/text form/)
    expect(withVar({ type: 'CHAR', at: 4096, form: 'zero' })).toThrow(/text form/)
  })

  it('counts a time in its unit, both ways', () => {
    const units = { ns: [1_500_000_000, 1500], us: [1_500_000, 1500], ms: [1500, 1500], s: [2, 2000], d: [19_781, 1_709_078_400_000] } as const
    for (const [unit, [stored, ms]] of Object.entries(units)) for (const type of ['TIME', 'DATE', 'LDT', 'TOD']) {
      const p = moduleProgram(plcWith({ name: 'D', type, at: 4096, unit }, { name: 'W', type: 'LINT', at: 4096 }, { name: 'A', type, at: 4096, unit, dims: [{ lo: 0, hi: 599 }] }))
      p.setInput('W', stored)
      expect([p.get('D'), p.get('A[0]')], `${type} ${unit}`).toEqual([ms, ms])
      same(p)
      p.setInput('W', 0)
      p.setInput('D', ms)
      expect(p.get('W')).toBe(stored)
      p.setInput('D', -ms)
      expect(p.get('W')).toBe(-stored)
      same(p)
    }
    const p = moduleProgram(plcWith({ name: 'D', type: 'DATE', at: 4096, unit: 'd' }, { name: 'W', type: 'LINT', at: 4096 }))
    p.setInput('D', 86_400_000 * 3 - 1)
    expect(p.get('W')).toBe(2) // a moment of a day is of that day
    p.setInput('D', -1)
    expect(p.get('W')).toBe(-1)
    for (const unit of ['h', '', 5]) expect(withVar({ type: 'DATE', at: 4096, unit }), String(unit)).toThrow(/a unit that cannot be read/)
    expect(withVar({ type: 'DINT', at: 4096, unit: 's' })).toThrow(/a unit that cannot be read/)
    expect(withVar({ hold: 1 })).toThrow(/a hold that cannot be read/)
  })

  it('keeps a time or a date in 32 bits when its size says, and leaves the next four bytes alone', () => {
    for (const type of ['TIME', 'DATE', 'TOD']) {
      const p = filled(
        plcWith(
          rawFill,
          { name: 'T', type, at: 4100, unit: 'ms', size: 4 }, { name: 'W', type: 'DINT', at: 4100 }, { name: 'Next', type: 'DINT', at: 4104 },
          // each element 8 bytes apart, a DINT between them, and the run of them long enough to be found by name
          { name: 'A', type, at: 4200, unit: 's', size: 4, dims: [{ lo: 0, hi: 599, stride: 8 }] }, { name: 'A7', type: 'DINT', at: 4256 }, { name: 'Gap7', type: 'DINT', at: 4260 },
          { name: 'L', type, at: 9000, unit: 'ms', size: 4, dims: [{ lo: 0, hi: 9 }] },
        ),
      )
      same(p)
      p.setInput('W', -1500)
      expect(p.get('T'), type).toBe(-1500)
      const next = p.get('Next')
      p.setInput('T', 700)
      expect([p.get('W'), p.get('Next')], type).toEqual([700, next])
      p.setInput('T', 2 ** 31)
      expect(p.get('W'), 'wraps, as a 64-bit one does').toBe(-(2 ** 31))
      p.setInput('A7', 3)
      expect(p.get('A[7]')).toBe(3000)
      const gap = p.get('Gap7')
      p.setInput('A[7]', 9000)
      expect([p.get('A7'), p.get('Gap7')]).toEqual([9, gap])
      same(p)
    }
    const at = (v: object): (() => unknown) => () => moduleProgram(plcWith({ name: 'T', type: 'TIME', size: 4, ...v }))
    expect(at({ at: 4100 })).not.toThrow()
    expect(at({ at: 4098 })).toThrow(/outside/)
    expect(at({ at: 65532 })).not.toThrow()
    expect(at({ at: 65533 })).toThrow(/outside/)
    for (const size of [2, 16, '4', 0]) expect(withVar({ type: 'TIME', at: 4096, size }), String(size)).toThrow(/a size that cannot be read/)
    for (const type of ['DINT', 'LINT', 'STRING']) expect(withVar({ type, at: 4096, size: 4, length: 4 }), type).toThrow(/a size that cannot be read/)
    expect(withVar({ type: 'LDT', at: 4096, size: 8 })().vars.at(-1)!.size).toBe(8)
  })
})

describe('a module that holds forces', () => {
  const PROBES = [{ name: 'Calls', type: 'DINT', at: 2048 + 28 }, ...['Var', 'Elem', 'Bit', 'On'].map((n, i) => ({ name: `Last${n}`, type: 'DINT', at: 2048 + 32 + 4 * i }))]
  const holding = (o: FixtureOptions = { force: true }, ...vars: object[]): PlcModule => {
    const s = fixtureManifest(sha256HexOfBytes(fixtureModule(o)))
    return moduleOf(projectModule('m', fixtureModule(o), { ...s, variables: [...(s.variables as object[]), ...PROBES, ...vars] }))
  }
  const last = (p: ReturnType<typeof moduleProgram>): unknown[] => ['Calls', 'LastVar', 'LastElem', 'LastBit', 'LastOn'].map((n) => p.get(n))

  it('keeps the value through the scan, where one that does not is written around it', () => {
    for (const force of [true, false]) {
      const p = moduleProgram(holding({ force }))
      const link = new LocalPlcLink(p)
      link.setForces({ 'L1.Count': 50 })
      const within: unknown[] = []
      const scan = p.scanTask.bind(p)
      // what the program has when its scan ends, before the app writes the force again
      p.scanTask = (i, dt) => { scan(i, dt); within.push(p.get('L1.Count')) }
      for (let i = 0; i < 3; i++) link.stepTask(0, {}, 0.01)
      expect(within).toEqual(Array(3).fill(force ? 50 : 51))
      expect(p.get('L1.Count')).toBe(50)
      link.setForces({})
      link.stepTask(0, {}, 0.01)
      expect(p.get('L1.Count')).toBe(51)
    }
  })

  it('is told before the next scan, once for each change, and of nothing when nothing was held', () => {
    const p = moduleProgram(holding({ force: true }))
    const link = new LocalPlcLink(p)
    link.setForces({})
    link.stepTask(0, {}, 0.01)
    expect(p.get('Calls')).toBe(0)
    link.setForces({ 'L1.Count': 50 })
    expect(p.get('Calls')).toBe(0)
    link.stepTask(0, {}, 0.01)
    expect(last(p)).toEqual([1, 2, 0, -1, 1])
    link.stepTask(0, {}, 0.01)
    expect(p.get('Calls')).toBe(1)
    link.setForces({ 'L1.Count': 60 })
    link.stepTask(0, {}, 0.01)
    expect([last(p), p.get('L1.Count')]).toEqual([[3, 2, 0, -1, 1], 60])
    link.setForces({})
    link.stepTask(0, {}, 0.01)
    expect(last(p)).toEqual([4, 2, 0, -1, 0])
  })

  it('is told which variable, which element and which bit, under any name of it', () => {
    const m = holding({ force: true }, { name: 'Arr', type: 'INT', at: 4096, dims: [{ lo: 1, hi: 2 }, { lo: 0, hi: 2 }] }, { name: 'Long', type: 'DINT', at: 8192, dims: [{ lo: -1, hi: 2 }, { lo: 0, hi: 299 }] })
    const place = (name: string): number => [...(fixtureManifest('').variables as { name: string }[]).map((v) => v.name), ...PROBES.map((v) => v.name), 'Arr', 'Long'].indexOf(name)
    for (const [name, value, want] of [['l1.count', 5, [2, 0, -1]], ['Count', 5, [2, 0, -1]], ['%IX0.3', true, [place('In3'), 0, -1]], ['Arr[2,1]', 5, [place('Arr'), 4, -1]], ['long[0,7]', 5, [place('Long'), 307, -1]], ['L1.Mode.4', false, [place('L1.Mode'), 0, 4]], ['Arr[1,2].15', true, [place('Arr'), 2, 15]], ['Long[2,299].31', true, [place('Long'), 1199, 31]], ['In3', true, [place('In3'), 0, -1]]] as const) {
      const p = moduleProgram(m)
      const link = new LocalPlcLink(p)
      link.setForces({ [name]: value })
      link.stepTask(0, {}, 0.01)
      expect(last(p), name).toEqual([1, ...want, 1])
    }
  })

  it('is not told of what it cannot hold, which is written around the scan', () => {
    const m = holding({ force: true }, { name: 'Loose', type: 'DINT', at: 2048 + 20, hold: false }, { name: 'Arr', type: 'INT', at: 4096, hold: false, dims: [{ lo: 0, hi: 3 }] })
    const p = moduleProgram(m)
    const link = new LocalPlcLink(p)
    link.setForces({ Loose: 7, 'Arr[1]': 8, Nope: 1 })
    link.stepTask(0, {}, 0.01)
    expect([p.get('Calls'), p.get('Loose'), p.get('Arr[1]')]).toEqual([0, 7, 8])
    expect(['Loose', 'Arr[1]', 'arr[2].3', 'L1.Count', 'Count', 'L1.Mode.2', '%IX0.3'].map((n) => moduleHolds(m, n))).toEqual([false, false, false, true, true, true, true])
    const plain = holding({})
    expect(['L1.Count', 'count', 'L1.Count.3', 'Nope'].map((n) => moduleHolds(plain, n))).toEqual([false, false, false, true])
  })

  it('is not told of one bit of what it can only hold whole, and says so', () => {
    const m = holding({ force: true }, { name: 'W', type: 'WORD', at: 4096, hold: 'whole' }, { name: 'A', type: 'INT', at: 8192, hold: 'whole', dims: [{ lo: 0, hi: 999 }] })
    expect(['W', 'W.3', 'A[7]', 'A[7].3', 'L1.Mode.3'].map((n) => moduleHolds(m, n))).toEqual([true, false, true, false, true])
    const p = moduleProgram(m)
    const link = new LocalPlcLink(p)
    link.setForces({ 'W.3': true, 'A[7].2': true })
    link.stepTask(0, {}, 0.01)
    expect([p.get('Calls'), p.get('W'), p.get('A[7]')]).toEqual([0, 8, 4])
    link.setForces({ W: 5 })
    link.stepTask(0, {}, 0.01)
    expect(last(p)[0]).toBe(1)
  })

  it('is written around the scan as well, whatever the module makes of being told', () => {
    // the fixture keeps Count alone, and lets Run follow Eye
    const p = moduleProgram(holding({ force: true }))
    const link = new LocalPlcLink(p, { inputs: ['Eye'], outputs: ['Run'] })
    link.setForces({ Run: true })
    expect(link.step({ Eye: false }, 0.01).Run).toBe(true)
    expect(p.get('Calls')).toBe(1)
  })

  it('is known without running any of it, and only by a function', () => {
    expect(holding({ force: true, hangInit: true }).holds).toBe(true)
    expect(holding({}).holds).toBe(false)
    const not = holding({ forceIs: 'memory' })
    expect(not.holds).toBe(false)
    expect(moduleProgram(not).hold).toBeUndefined()
  })

  it('holds nothing after a restart, and is held again by a new link', () => {
    const p = moduleProgram(holding({ force: true }))
    new LocalPlcLink(p).setForces({ 'L1.Count': 50 })
    p.scanTask(0, 0.01)
    const link = new LocalPlcLink(p).restarted({ inputs: [], outputs: [] })!
    link.stepTask(0, {}, 0.01)
    expect([p.get('L1.Count'), p.get('Calls')]).toEqual([1, 0])
    link.setForces({ 'L1.Count': 9 })
    link.stepTask(0, {}, 0.01)
    expect([p.get('L1.Count'), p.get('Calls')]).toEqual([9, 1])
  })

  it('faults the program when it faults, as a scan does', () => {
    const p = moduleProgram(holding({ force: true }))
    const link = new LocalPlcLink(p)
    link.setForces({ 'L1.Count': 5 })
    p.setInput('L1.Mode', 4)
    expect(() => link.stepTask(0, {}, 0.01)).toThrow(ModuleFault)
  })
})

describe('tasks that are not periodic', () => {
  /** the fixture's one task, as `task` says, on a step of 1/60 s */
  const rig = (task: object) => {
    const ctl = new SimController(new LocalPlcLink(moduleProgram({ ...plc(), manifest: manifest((s) => (s.tasks = [{ name: 'T', programs: ['L1'], ...task }]))() }), { inputs: ['Eye'], outputs: ['Run'] }))
    const engine = new TaskScheduler(ctl)
    return (inputs: Record<string, TagValue>): [number, unknown, number] => {
      ctl.setExternalInputs(inputs)
      const { scans } = engine.advance(1 / 60)
      return [scans, ctl.watch['L1.Count'], ctl.watch['L1.At'] as number]
    }
  }

  it('runs a step task once each step, on the step as its time', () => {
    const step = rig({ kind: 'step' })
    expect(step({})).toEqual([1, 1, expect.closeTo(16.6667, 3)])
    expect(step({})).toEqual([1, 2, expect.closeTo(33.3333, 3)])
  })

  it('runs an event task on the rising edge of an input alone, and counts only those', () => {
    for (const [trigger, input] of [['l1.eye', 'Eye'], ['%IX0.3', '%IX0.3']] as const) {
      const step = rig({ kind: 'event', trigger })
      expect([false, true, true, false, true].map((on) => step({ [input]: on }).slice(0, 2)), trigger).toEqual([[0, 0], [1, 1], [0, 1], [0, 1], [1, 2]])
    }
  })

  it('runs one whose trigger is on from the start, on the time that has passed, and again after a restart', () => {
    const step = rig({ kind: 'event', trigger: 'L1.Eye' })
    expect(step({ Eye: true }).slice(0, 2)).toEqual([1, 1])
    step({ Eye: false })
    expect(step({ Eye: true })).toEqual([1, 2, expect.closeTo(50, 2)])
    const p = moduleProgram({ ...plc(), manifest: manifest((s) => (s.tasks = [{ name: 'T', kind: 'event', trigger: 'L1.Eye' }]))() })
    for (let i = 0; i < 2; i++) {
      p.setInput('L1.Eye', true)
      p.scanTask(0, 0.01)
      expect(p.taskRan!(0)).toBe(true)
      p.scanTask(0, 0.01)
      expect(p.taskRan!(0)).toBe(false)
      p.restart!()
    }
  })

  it('takes turns by kind and priority', () => {
    const order: number[] = []
    const t = (kind: 'periodic' | 'event' | 'step', priority: number) => ({ name: kind, kind, priority, periodSec: kind === 'periodic' ? 0.01 : 0, programs: [] })
    const engine = new TaskScheduler({ tasks: [t('step', 0), t('event', 5), t('event', 1), t('periodic', 9)], tick: () => {}, tickTask: (i) => order.push(i), taskRan: (i) => i !== 1 })
    expect(engine.advance(0.01).scans).toBe(3)
    expect(order).toEqual([3, 2, 1, 0])
  })
})
