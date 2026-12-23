import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { afterAll, describe, expect, it } from 'vitest'
import { isOipScript } from '../core/parts/oipSource'
import { manifestOfPackage, type PartPackage } from '../core/parts/partPackage'
import { clearPackages, setBuiltInPackages } from '../core/parts/partRegistry'
import { upgradeStoredPackage } from '../core/parts/partUpgrade'
import { carriedParams, currentShippedPart, runsJavaScript, shippedJsKey, shippedPartSwap, type ShippedJsFacts } from '../core/parts/shippedJsSwap'
import { SHIPPED_JS_FACTS, SHIPPED_JS_PARTS } from '../core/parts/shippedJsParts.generated'
import { validateProject, type ProjectJSON } from '../core/project/project'
import { folderFilesToProject, folderRunsJavaScript, projectToFolderFiles } from '../core/project/projectFolder'
import { buildPackage } from './buildPackage'
import { shippedParts } from './shippedParts.node'

// The table of shipped JavaScript versions, worked out from the old-parts corpus. After a catalog part changes,
// `npm run parts:record` writes it again (OIP_RECORD_CORPUS=1).
const CORPUS = 'test-corpus/parts/'
const TABLE = 'src/core/parts/shippedJsParts.generated.ts'
const now = shippedParts()
const current = new Map(now.map((p) => [p.id, p]))
const old = readdirSync(CORPUS).flatMap((id) => readdirSync(CORPUS + id).map((file) => ({
  name: `${id}/${file}`, pkg: upgradeStoredPackage(JSON.parse(readFileSync(`${CORPUS}${id}/${file}`, 'utf8')) as PartPackage).pkg,
}))).filter(({ pkg }) => !isOipScript(pkg.behavior))

function factsOf(was: PartPackage, is: PartPackage): ShippedJsFacts {
  const differs: NonNullable<ShippedJsFacts['was']> = {}
  for (const [key, spec] of Object.entries(is.params)) {
    const before = was.params[key]?.default
    if (before !== undefined && typeof before !== 'object' && before !== spec.default) differs[key] = before as string
  }
  // the one steel color painted the rails too
  const rails = is.params.railColor && was.params.color && !was.params.railColor
  return {
    ...(was.commsParam ? { comms: was.commsParam } : {}),
    ...(Object.keys(differs).length ? { was: differs } : {}),
    ...(rails ? { from: { railColor: 'color' } } : {}),
  }
}

function table() {
  const facts: string[] = []
  const parts: Record<string, Record<string, number>> = {}
  for (const { pkg } of old) {
    const is = current.get(pkg.id)
    if (!is) continue
    const json = JSON.stringify(factsOf(pkg, is))
    if (!facts.includes(json)) facts.push(json)
    ;(parts[pkg.id] ??= {})[shippedJsKey(pkg)] = facts.indexOf(json)
  }
  return { facts: facts.map((f) => JSON.parse(f) as ShippedJsFacts), parts }
}

describe('catalog parts saved as JavaScript', () => {
  setBuiltInPackages(now)
  afterAll(() => { setBuiltInPackages([]); clearPackages() })

  it('knows every JavaScript version the app shipped', () => {
    const { facts, parts } = table()
    if (process.env.OIP_RECORD_CORPUS === '1') {
      writeFileSync(TABLE, '// Generated from test-corpus/ by npm run parts:record. The key is shippedJsKey, the value an index into the facts.\n' +
        "import type { ShippedJsFacts } from './shippedJsSwap'\n\n" +
        `export const SHIPPED_JS_FACTS: readonly ShippedJsFacts[] = ${JSON.stringify(facts)}\n\n` +
        `export const SHIPPED_JS_PARTS: Readonly<Record<string, Readonly<Record<string, number>>>> = ${JSON.stringify(parts).replace(/\},/g, '},\n')}\n`)
      return
    }
    expect(SHIPPED_JS_FACTS).toEqual(facts)
    expect(SHIPPED_JS_PARTS).toEqual(parts)
  })
  const copyOf = (id: string, find: (p: PartPackage) => boolean = () => true) => old.find(({ pkg }) => pkg.id === id && find(pkg))!.pkg
  const open = (packages: unknown[], parts: { packageId: string; params: Record<string, unknown>; name?: string }[]) => {
    const r = validateProject({ version: 9, name: 'Old line', packages, scene: { version: 4, parts: parts.map((p, i) => ({ id: `p${i}`, type: 'part', position: [i, 0, 0], rotationY: 0.5, ...p })) } })
    if (!r.ok) throw new Error(r.errors.join('; '))
    return { ...r, library: new Map(r.project.packages!.map((p) => [p.id, p])), params: r.project.scene.parts.map((p) => p.params as unknown as Record<string, unknown>) }
  }

  it('replaces every shipped version with the part the app has now', () => {
    for (const { name, pkg } of old) {
      if (!current.has(pkg.id)) continue
      expect(shippedPartSwap(pkg)?.pkg.behavior, name).toBe(current.get(pkg.id)!.behavior)
    }
  })

  it('keeps a placed part where it is, with its settings and tags', () => {
    const belt = copyOf('oip.belt-conveyor', (p) => p.commsParam !== undefined)
    const { library, project, params, repairs } = open([belt], [{ packageId: belt.id, name: 'Infeed', params: { speed: 0.8, width: 0.9, enableComms: true, runningTag: 'Infeed_Running' } }])
    expect(library.get(belt.id)!.behavior).toBe(current.get(belt.id)!.behavior)
    expect(project.scene.parts[0]).toMatchObject({ name: 'Infeed', position: [0, 0, 0], rotationY: 0.5 })
    expect(params[0]).toMatchObject({ speed: 0.8, width: 0.9, runningTag: 'Infeed_Running' })
    expect(params[0]).not.toHaveProperty('enableComms')
    expect(repairs).toBeUndefined()
  })

  it('leaves the tags of a part whose comms were off unconnected, and says so', () => {
    const belt = copyOf('oip.belt-conveyor', (p) => p.commsParam !== undefined)
    const { params, repairs } = open([belt], [{ packageId: belt.id, name: 'Infeed', params: { enableComms: false, runningTag: 'Infeed_Running' } }])
    expect(params[0]!.runningTag).toBe('')
    expect(repairs).toEqual([expect.stringMatching(/scene\.parts\[0\] \(Infeed\).*Infeed_Running/)])
  })

  it('keeps the settings of parts that were already carried over', () => {
    // a folder can hold the old part beside a scene saved since, which has no switch
    const belt = copyOf('oip.belt-conveyor', (p) => p.commsParam !== undefined)
    expect(carriedParams(shippedPartSwap(belt)!, { runningTag: 'Infeed_Running' }).params.runningTag).toBe('Infeed_Running')
  })

  it('keeps the colors a platform and an unset spawner had', () => {
    const platform = copyOf('oip.platform')
    const spawner = copyOf('oip.box-spawner', (p) => p.params.boxColor!.default === '#cc8844')
    const { params } = open([platform, spawner], [{ packageId: platform.id, params: { color: '#112233' } }, { packageId: spawner.id, params: {} }])
    expect(params[0]).toMatchObject({ color: '#112233', railColor: '#112233' })
    expect(params[1]!.boxColor).toBe('#cc8844')
  })

  it('replaces the copies in a project folder, whatever its line endings', () => {
    // one version of each part, as the folder of an old project held it
    const oldest = [...new Map(old.filter(({ pkg }) => current.has(pkg.id)).map(({ pkg }) => [pkg.id, pkg])).values()]
    const files = projectToFolderFiles({ version: 9, name: 'Old line', packages: oldest, scene: { version: 4, parts: [] } } as unknown as ProjectJSON)
    const crlf = files.map((f) => typeof f.contents === 'string' ? { ...f, contents: f.contents.replace(/\r?\n/g, '\r\n') } : f)
    expect(files.filter((f) => f.path.endsWith('/behavior.js'))).toHaveLength(oldest.length)
    for (const disk of [files, crlf]) {
      expect(folderRunsJavaScript(disk)).toBe(false)
      const read = folderFilesToProject(disk, { bakePart: (manifest) => ({ error: 'ran the script of ' + (JSON.parse(manifest) as { id: string }).id }) })
      if (!read.ok) throw new Error(read.errors.join('; '))
      const left = read.project.packages!.filter((p) => !isOipScript(p.behavior)).map((p) => p.id)
      expect(left).toEqual([])
    }
  })

  it('knows every shipped version from the two files of its folder', () => {
    for (const { name, pkg } of old) {
      if (!current.has(pkg.id)) continue
      const manifest = JSON.stringify(manifestOfPackage(pkg))
      expect(currentShippedPart(manifest, pkg.behavior)?.behavior, name).toBe(current.get(pkg.id)!.behavior)
      expect(currentShippedPart(manifest, pkg.behavior + '\n// edited'), name).toBeNull()
      expect(runsJavaScript(manifest, pkg.behavior + '\n// edited'), name).toBe(true)
    }
  })

  it('leaves an edited copy as JavaScript', () => {
    const belt = copyOf('oip.belt-conveyor')
    const edited = { ...belt, behavior: belt.behavior + '\n// slower' }
    expect(shippedPartSwap(edited)).toBeNull()
    expect(open([edited], [{ packageId: belt.id, params: {} }]).library.get(belt.id)!.behavior).toBe(edited.behavior)
  })

  it.each(['oip.klt-bin', 'oip.drum', 'oip.ibc-tote', 'oip.tote'])('writes the retired %s as OIP Script with the settings it declared', (id) => {
    const files = readdirSync(CORPUS + id)
    let converted = 0
    for (const file of files) {
      const raw = JSON.parse(readFileSync(`${CORPUS}${id}/${file}`, 'utf8')) as PartPackage
      const { pkg } = upgradeStoredPackage(raw)
      expect(isOipScript(pkg.behavior)).toBe(true)
      const { params: _derived, ...manifest } = pkg
      expect(buildPackage(manifest as never, pkg.behavior).params).toEqual(raw.params)
      if (isOipScript(raw.behavior)) continue
      converted++
      const windows = raw.behavior.replace(/\r?\n/g, '\r\n')
      expect(runsJavaScript(JSON.stringify(manifestOfPackage(raw)), windows)).toBe(false)
      expect(runsJavaScript(JSON.stringify(manifestOfPackage(raw)), raw.behavior + '\n// edited')).toBe(true)
    }
    expect(converted).toBeGreaterThan(0)
  })
})
