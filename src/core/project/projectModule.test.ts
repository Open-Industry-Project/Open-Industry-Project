import { describe, expect, it } from 'vitest'
import { bytesToBase64 } from '../parts/partAssets'
import { agreedBaseline, planFolderSync, sceneUntouched } from './folderSync'
import { PARAMETER_PROJECT_VERSION, emptyProject, PROJECT_VERSION, projectToScene, serializeProject, trimForExport, validateProject, type ProjectJSON } from './project'
import { oipBytesToProject, projectToOipBytes } from './projectArchive'
import { folderFilesToProject, isPartSourceFile, projectToFolderFiles, unreferencedProjectFiles } from './projectFolder'
import { MAX_MODULE_FILE_BYTES, MODULE_MANIFEST_FILE, moduleKey, projectModule, sameModule, type ProjectModule } from './projectModule'

const WASM = Uint8Array.from([0, 97, 115, 109, 1, 0, 0, 0, 255, 254, 0, 13, 10])
const module = (name = 'line', manifest: Record<string, unknown> = { oip: 1, tasks: [] }, bytes = WASM): ProjectModule => projectModule(name, bytes, manifest)
const project = (m?: ProjectModule): ProjectJSON => ({ ...emptyProject('P'), stProgram: 'VAR x : BOOL; END_VAR\nx := TRUE;\n', ...(m ? { module: m } : {}) })
const read = (p: ProjectJSON): ReturnType<typeof validateProject> => validateProject(JSON.parse(serializeProject(p)))
const manifestOf = (files: { path: string; contents: string | Uint8Array }[]): Record<string, unknown> => JSON.parse(files.find((f) => f.path === 'project.json')!.contents as string) as Record<string, unknown>
const errorsOf = (r: ReturnType<typeof validateProject>): string => (r.ok ? '' : r.errors.join('; '))

describe('a project holding a compiled program', () => {
  it('reads back the same from a document, a folder and a .oip, with its text beside it', async () => {
    const p = project(module())
    const doc = read(p)
    const folder = folderFilesToProject(projectToFolderFiles(p))
    const oip = await oipBytesToProject(await projectToOipBytes(p))
    for (const r of [doc, folder, oip]) {
      expect(errorsOf(r)).toBe('')
      if (!r.ok) continue
      expect(r.project.module).toEqual(p.module)
      expect(r.project.stProgram).toBe(p.stProgram)
      expect(moduleKey(r.project.module!)).toBe(moduleKey(p.module!))
    }
    expect(projectToScene(p).module).toEqual(p.module)
    expect(trimForExport(p, { tests: true, unusedParts: true }).module).toEqual(p.module)
  })

  it('is kept with no program text', () => {
    const { stProgram: _text, ...p } = project(module())
    const r = folderFilesToProject(projectToFolderFiles(p))
    expect(r.ok && r.project.module).toEqual(p.module)
  })

  it('is written in the current format, past the format 8 that builds from before modules refuse', () => {
    expect((JSON.parse(serializeProject(project(module()))) as { version: number }).version).toBe(PROJECT_VERSION)
    expect(manifestOf(projectToFolderFiles(project(module()))).version).toBe(PROJECT_VERSION)
    expect((JSON.parse(serializeProject(project())) as { version: number }).version).toBe(PROJECT_VERSION)
    expect(PROJECT_VERSION).toBeGreaterThanOrEqual(8)
    expect(serializeProject(project())).not.toContain('module')
    expect(errorsOf(validateProject({ ...project(), version: PARAMETER_PROJECT_VERSION + 1 }))).toMatch(/newer version/)
  })

  it('keeps its bytes as a file named by their hash, which nothing calls unreferenced', () => {
    const files = projectToFolderFiles(project(module()))
    const bin = files.find((f) => f.path.endsWith('.wasm'))!
    expect(bin.path).toBe(`plc/assets/${module().sha256}.wasm`)
    expect(bin.contents).toEqual(WASM)
    expect(files.find((f) => f.path === 'project.json')!.contents).not.toContain(bytesToBase64(WASM))
    expect(unreferencedProjectFiles(files)).toEqual([])
    expect(isPartSourceFile(bin.path)).toBe(false) // the folder sync carries it
  })

  it('moves a replaced module through the folder sync: new file in, old file out, scene reloaded', () => {
    const before = projectToFolderFiles(project(module()))
    const next = projectToFolderFiles(project(module('line', { oip: 1, tasks: [] }, Uint8Array.from([...WASM, 1]))))
    const base = agreedBaseline(before, before)
    const plan = planFolderSync(base, next, before)
    expect(plan.conflicts).toEqual([])
    expect(plan.write.map((f) => f.path).some((p) => p.endsWith('.wasm'))).toBe(true)
    expect(plan.remove).toEqual([`plc/assets/${module().sha256}.wasm`])
    const m = (f: typeof before): string => f.find((x) => x.path === 'project.json')!.contents as string
    expect(sceneUntouched(['project.json'], m(before), m(next))).toBe(false)
  })
})

describe('a module that is not what it says it is refuses the project', () => {
  const doc = (change: (m: Record<string, unknown>) => void): string => {
    const d = JSON.parse(serializeProject(project(module()))) as { module: Record<string, unknown> }
    change(d.module)
    return errorsOf(validateProject(d))
  }
  it('in a document', () => {
    expect(doc(() => {})).toBe('')
    expect(doc((m) => (m.data = bytesToBase64(Uint8Array.from([1, 2, 3]))))).toMatch(/does not match its sha256/)
    expect(doc((m) => (m.sha256 = 'x'))).toMatch(/does not match its sha256/)
    expect(doc((m) => (m.data = 'not base64!'))).toMatch(/not base64/)
    expect(doc((m) => (m.data = ''))).toMatch(/not base64/)
    expect(doc((m) => delete m.manifest)).toMatch(/its manifest/)
    expect(doc((m) => (m.manifest = []))).toMatch(/its manifest/)
    expect(errorsOf(validateProject({ ...project(), module: null }))).toMatch(/must hold/)
    expect(errorsOf(validateProject({ ...project(), module: module('big', {}, new Uint8Array(MAX_MODULE_FILE_BYTES + 1)) }))).toMatch(/larger than 16 MB/)
  })

  it('in a folder', () => {
    const folder = (change: (files: { path: string; contents: string | Uint8Array }[], manifest: Record<string, Record<string, unknown>>) => unknown): string => {
      let files = projectToFolderFiles(project(module()))
      const manifest = manifestOf(files) as Record<string, Record<string, unknown>>
      const out = change(files, manifest)
      if (Array.isArray(out)) files = out as typeof files
      return errorsOf(folderFilesToProject(files.map((f) => (f.path === 'project.json' ? { ...f, contents: JSON.stringify(manifest) } : f))))
    }
    expect(folder(() => {})).toBe('')
    expect(folder((f) => f.filter((x) => !x.path.endsWith('.wasm')))).toMatch(/\.wasm" not found/)
    expect(folder((f) => f.map((x) => (x.path.endsWith('.wasm') ? { ...x, contents: Uint8Array.from([1]) } : x)))).toMatch(/does not match its contents/)
    expect(folder((f) => f.filter((x) => x.path !== MODULE_MANIFEST_FILE))).toMatch(/module\.json" not found/)
    expect(folder((f) => f.map((x) => (x.path === MODULE_MANIFEST_FILE ? { ...x, contents: '{' } : x)))).toMatch(/not valid JSON/)
    expect(folder((_f, m) => (m.module!.file = '../../secret.wasm'))).toMatch(/not a module file path/)
    expect(folder((_f, m) => ((m as Record<string, unknown>).module = 'line.wasm'))).toMatch(/must name/)
  })
})

describe('what consent is given to', () => {
  it('is what is in the module, whatever its fields say', () => {
    const a = module()
    expect(moduleKey({ ...a, sha256: 'forged', name: 'other' })).toBe(moduleKey(a))
    expect(moduleKey({ ...a, data: bytesToBase64(Uint8Array.from([...WASM, 0])) })).not.toBe(moduleKey(a))
    expect(moduleKey({ ...a, manifest: { oip: 1, tasks: [1] } })).not.toBe(moduleKey(a))
  })
  it('is the same after a save and a load, so a question is not asked twice', () => {
    const r = read(project(module()))
    expect(r.ok && moduleKey(r.project.module!)).toBe(moduleKey(module()))
    expect(sameModule(r.ok ? r.project.module! : null, module())).toBe(true)
  })
})
