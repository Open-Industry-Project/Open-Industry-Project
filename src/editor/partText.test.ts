// Translated part text: it reaches the labels on screen and nothing else, and it goes where the part goes.

import { readdirSync, readFileSync } from 'node:fs'
import initContacts from '../sim/contactModule'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { asNewPartFrom } from '../core/builtInVersion'
import { setLocale } from '../core/i18n'
import { packageParamSpecs } from '../core/packageParams'
import { partToOippartBytes } from '../core/parts/partArchive'
import { partDisplayName } from '../core/parts/partDisplayName'
import { localeOf, unusedLocaleKeys, validateLocales, withoutLocalizedNames } from '../core/parts/partLocales'
import { manifestOfPackage, PACKAGE_FORMAT, type PackageProblem, type PartPackage } from '../core/parts/partPackage'
import { getPackage, registerPackage, unregisterPackage } from '../core/parts/partRegistry'
import { validatePartPackage } from '../core/parts/partValidate'
import { PROJECT_VERSION, serializeProject, validateProject, type ProjectJSON } from '../core/project/project'
import { folderFilesToProject, isPartSourceFile, projectToFolderFiles, unreferencedProjectFiles } from '../core/project/projectFolder'
import { createSdkPart } from '../core/scene/scene'
import { SCENE_VERSION, type SceneJSON } from '../core/types'
import { buildPackage } from '../sim/buildPackage'
import { nativeScene } from '../sim/nativeScene'
import { shippedParts } from '../sim/shippedParts.node'
import { setPartInfo, type AuthoringDeps } from './controller/partAuthoring'
import { packageMatches, packageName, partText, shownPartName, shownSpec } from './partText'
import { bakePart } from './parts/bakePart'
import { parsePartBytes, parsePartText, serializePart } from './parts/partFile'
import { ioListCsv } from './program/ioAssign'

await initContacts()

const BEHAVIOR = `
definePart({
  params: {
    enableComms: { type: 'boolean', default: true },
    speed: { type: 'number', default: 0.6, min: 0, max: 4, step: 0.1, label: 'Lift speed (m/s)', group: 'Drive' },
    mode: { type: 'enum', default: 'auto', options: [{ value: 'auto', label: 'Automatic' }, { value: 'hand', label: 'Manual' }], label: 'Mode' },
    runTag: { type: 'tag', default: 'Run', dir: 'in', stType: 'BOOL', label: 'Run tag' },
  },
  step(ctx) {},
})
`
const crane = (): PartPackage =>
  buildPackage(
    {
      id: 'acme.stacker-crane',
      name: 'Stacker Crane',
      description: 'Stores pallets in a rack.',
      geometry: { kind: 'rig', links: [{ name: 'mast', shape: { kind: 'box', size: [1, 4, 1] }, offset: [0, 2, 0] }], joints: [] },
      locales: {
        'zh-CN': {
          name: '堆垛机',
          description: '将托盘存入货架。',
          params: { speed: { label: '升降速度 (m/s)' }, mode: { label: '模式', options: { auto: '自动', hand: '手动' } } },
          text: { Drive: '驱动' },
        },
        de: { name: 'Regalbediengerät' },
      },
    },
    BEHAVIOR,
  )

let pkg: PartPackage
beforeEach(() => {
  pkg = crane()
  registerPackage(pkg)
})
afterEach(() => {
  setLocale('en', null)
  unregisterPackage(pkg.id)
  unregisterPackage('oip.belt-conveyor')
})

const spec = (p: PartPackage, key: string) => packageParamSpecs(p).find((s) => s.key === key)!
const beltConveyor = (): PartPackage => shippedParts().find((p) => p.id === 'oip.belt-conveyor')!

describe('what is shown', () => {
  it("shows a custom part's own translations, and its own text in a language it has none for", () => {
    setLocale('zh-CN', new Map())
    expect(packageName(pkg)).toBe('堆垛机')
    const speed = shownSpec(spec(pkg, 'speed'), pkg)
    expect(speed.label).toContain('升降速度')
    expect(speed.key).toBe('speed')
    expect(speed.group).toBe('Drive') // the path a section is folded by
    expect(partText(pkg, 'Drive')).toBe('驱动')
    const mode = shownSpec(spec(pkg, 'mode'), pkg)
    expect(mode.kind === 'enum' && mode.options.map((o) => [o.value, o.label])).toEqual([['auto', '自动'], ['hand', '手动']])
    setLocale('fr', new Map())
    expect(packageName(pkg)).toBe('Stacker Crane')
    expect(shownSpec(spec(pkg, 'mode'), pkg).label).toBe(spec(pkg, 'mode').label)
  })

  it("shows the app's text on a built-in, until a project words it differently", () => {
    const belt = beltConveyor()
    setLocale('de', new Map([['partText.Belt Conveyor', 'Bandförderer'], ['partText.Belt color', 'Bandfarbe'], ['partText.Mode', 'Betriebsart']]))
    expect(packageName(belt)).toBe('Bandförderer')
    expect(packageName({ ...belt, name: 'Dock belt' })).toBe('Dock belt')
    const label = { key: 'c', label: 'Belt color', kind: 'text' } as Parameters<typeof shownSpec>[0]
    expect(shownSpec(label, belt).label).toBe('Bandfarbe')
    expect(shownSpec({ ...label, label: 'Tape color' }, belt).label).toBe('Tape color')
    // a custom part that happens to use the same word is not the app's to translate
    expect(shownSpec(spec(pkg, 'mode'), pkg).label).toBe('Mode')
  })

  it('shows a name the user gave as given, and finds a part by either language', () => {
    setLocale('zh-CN', new Map())
    const placed = createSdkPart(pkg, 'p1', [0, 0, 0])
    expect(shownPartName(placed, [placed])).toContain('堆垛机')
    expect(shownPartName({ ...placed, name: 'Crane A' }, [placed])).toBe('Crane A')
    for (const q of ['堆垛', 'stacker', 'acme.']) expect(packageMatches(pkg, q), q).toBe(true)
  })

  it('takes a language of the same script, never one of another', () => {
    const locales = { 'zh-CN': { name: 'simplified' }, pt: { name: 'pt' } }
    expect(localeOf(locales, 'zh-cn')?.name).toBe('simplified')
    expect(localeOf(locales, 'zh-SG')?.name).toBe('simplified')
    expect(localeOf(locales, 'zh-TW')).toBeUndefined()
    expect(localeOf(locales, 'pt-BR')?.name).toBe('pt')
  })
})

it('switching language leaves the I/O list, the saved project and the simulation data identical', () => {
  const belt = beltConveyor()
  registerPackage(belt)
  const lift = createSdkPart(pkg, 'p1', [0, 0, 0])
  const scene: SceneJSON = { version: SCENE_VERSION, parts: [{ ...lift, params: { ...lift.params, runTag: '%QX0.0' } }, createSdkPart(belt, 'p2', [4, 0, 0])] }
  const take = () => ({
    io: ioListCsv(scene, 'VAR\n  Run AT %QX0.0 : BOOL;\nEND_VAR'),
    sim: JSON.stringify(nativeScene(scene, true)),
    saved: serializeProject({ version: PROJECT_VERSION, name: 'P', packages: [pkg], scene }),
    exported: serializePart(pkg),
    logged: scene.parts.map((p) => partDisplayName(p, scene.parts)),
  })
  const english = take()
  expect(english.io).toMatch(/%QX0\.0,BOOL,PLC output,.*Stacker Crane/)
  setLocale('zh-CN', new Map([['partText.Belt Conveyor', '皮带输送机']]))
  // the language did change, or the comparison below shows nothing
  expect(scene.parts.map((p) => shownPartName(p, scene.parts)).join()).toMatch(/堆垛机.*皮带输送机/)
  expect(take()).toEqual(english)
  expect(english.sim).not.toContain('堆垛机')
})

describe('a renamed copy keeps its new name', () => {
  it('Save as New Part, and a part renamed in place', () => {
    setLocale('zh-CN', new Map([['partText.Belt Conveyor', '皮带输送机']]))
    const copy = asNewPartFrom(pkg, 'user.crane', 'Dock crane', undefined)
    expect(packageName(copy)).toBe('Dock crane')
    expect(shownSpec(spec(copy, 'mode'), copy).label).toBe('模式') // its settings are still the ones translated
    expect(packageName(asNewPartFrom(beltConveyor(), 'user.belt', 'Dock belt', beltConveyor()))).toBe('Dock belt')

    const ec = { readOnly: false, store: { getState: () => ({ bundledPackages: [] }), commitPackage: (_: string, p: PartPackage) => registerPackage(p, true) } } as unknown as AuthoringDeps
    expect(setPartInfo(ec, pkg.id, { name: 'Lager 3' })).toBe('')
    expect(packageName(getPackage(pkg.id)!)).toBe('Lager 3')
  })

  it('leaves a part with no translated name as it is', () => {
    const plain = { ...pkg, locales: { de: { text: { Drive: 'Antrieb' } } } }
    expect(withoutLocalizedNames(plain)).toBe(plain)
    expect(withoutLocalizedNames({ ...pkg, locales: { de: { name: 'x' } } })).not.toHaveProperty('locales')
  })
})

describe('translations survive export and import', () => {
  const project = (): ProjectJSON => ({ version: PROJECT_VERSION, name: 'P', packages: [pkg], scene: { version: SCENE_VERSION, parts: [] } })

  it('a .oippart, with a file for each language', async () => {
    const bytes = await partToOippartBytes(pkg)
    const { unzipSync } = await import('fflate')
    expect(Object.keys(unzipSync(bytes))).toEqual(expect.arrayContaining(['locales/zh-CN.json', 'locales/de.json']))
    const back = await parsePartBytes(bytes)
    if ('error' in back) throw new Error(back.error)
    expect(back.pkg).toEqual(pkg)
  })

  it('a .part.json and a one-file project', async () => {
    const back = await parsePartText(serializePart(pkg))
    if ('error' in back) throw new Error(back.error)
    expect(back.pkg.locales).toEqual(pkg.locales)
    const read = validateProject(JSON.parse(serializeProject(project())))
    if (!read.ok) throw new Error(read.errors.join('; '))
    expect(read.project.packages?.[0]?.locales).toEqual(pkg.locales)
  })

  it('a project folder, whose language files are the format\'s own', () => {
    const files = projectToFolderFiles(project())
    const zh = 'parts/acme.stacker-crane/locales/zh-CN.json'
    expect(files.map((f) => f.path)).toContain(zh)
    expect(isPartSourceFile(zh)).toBe(false)
    expect(unreferencedProjectFiles(files)).toEqual([])
    const read = folderFilesToProject(files, { bakePart })
    if (!read.ok) throw new Error(read.errors.join('; '))
    expect(read.project.packages?.[0]?.locales).toEqual(pkg.locales)
    const missing = folderFilesToProject(files.filter((f) => f.path !== zh), { bakePart })
    expect(missing.ok ? '' : missing.errors.join()).toContain('locales/zh-CN.json')
  })
})

it('keeps the format an older app opens: the same version, with translations an optional field', () => {
  // an app from before translations copies the fields it knows and refuses a format above its own
  expect(PACKAGE_FORMAT).toBe(7)
  expect(manifestOfPackage(pkg)).not.toHaveProperty('format')
  const { locales: _, ...old } = pkg
  expect(validatePartPackage(old as PartPackage)).toEqual([])
})

it('refuses translations that are not text, and reports ones that match nothing', () => {
  const problems = (locales: unknown): string[] => {
    const out: PackageProblem[] = []
    validateLocales(locales, out)
    return out.map((p) => p.field)
  }
  expect(problems(pkg.locales)).toEqual([])
  expect(problems({ de: { name: 5 } })).toEqual(['locales.de.name'])
  expect(problems({ '../x': {} })).toEqual(['locales.../x'])
  expect(problems({ de: 'locales/de.json' })).toEqual(['locales.de'])
  expect(problems({ de: {}, DE: {} })).toEqual(['locales.DE'])
  expect(unusedLocaleKeys({ ...pkg, locales: { de: { params: { sped: { label: 'x' }, mode: { options: { off: 'Aus' } } } } } })).toEqual(['de: params.sped', 'de: params.mode.options.off'])
})

it("keeps a label's trailing (...) in every locale pack, which the Inspector moves to the hover text", () => {
  const dir = new URL('./locales/', import.meta.url)
  const texts = JSON.parse(readFileSync(new URL('part-text.json', dir), 'utf8')) as string[]
  const wrong: string[] = []
  for (const file of readdirSync(dir).filter((f) => f.startsWith('locale-'))) {
    const pack = JSON.parse(readFileSync(new URL(file, dir), 'utf8')) as Record<string, string>
    // a hover text is a sentence, and Thai ends one without a full stop
    for (const text of texts.filter((x) => !x.endsWith('.'))) {
      const shown = pack[`partText.${text}`]
      if (shown !== undefined && / \(.*\)$/.test(text) !== / \(.*\)$/.test(shown)) wrong.push(`${file}: ${text} -> ${shown}`)
    }
  }
  expect(wrong).toEqual([])
})
