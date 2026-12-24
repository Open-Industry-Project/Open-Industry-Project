// Agent tools for part definitions (docs/agent-tools.md): read the Part SDK and any part's source, check a draft
// without keeping it, make a new part, change one, and give a rig link an imported model. They write through the
// same paths the editor's part authoring uses (controller/partAuthoring.ts): a new part joins the project's parts
// (store.addUserPackage), and a change is one package commit (store.commitPackage), so editing a built-in makes this
// project's own version of it, as an in-app edit does.

import { getPackage, hasPackage, registerPackage } from '../../core/parts/partRegistry'
import { prepareScriptCompiler } from '../../core/parts/oipBackend'
import { EMPTY_OIP_PART, isOipScript, JS_PARTS_END } from '../../core/parts/oipSource'
import { manifestGeometry, manifestOfPackage, type PackageManifest, type PartPackage, type PartPackageGeometry, type RigLink } from '../../core/parts/partPackage'
import { partFootprint } from '../../core/parts/partGeometry'
import { partAdvice } from '../../core/parts/partAdvice'
import { mergeRigEdits, RigMergeError } from '../../core/parts/rigMerge'
import { base64ToBytes } from '../../core/parts/partAssets'
import { drawnElsewhere, emptyBox, growBox, meshLinkBox, parseGlb } from '../../core/glbBox'
import { qApply, rigWorldPoses, type RigParams } from '../../core/rig/rigPose'
import { createSdkPart, partIdSuffix } from '../../core/scene/scene'
import { checkManifestAgainst, type SchemaProblem } from '../../core/manifestSchemaCheck'
import { stepUpAxisGuess, type StepUpAxis } from '../../core/stepToGlb'
import { prepareLegacyJsCompat } from '../../sim/legacyJsCompat'
import { validatePart, type PartDiagnostic } from '../../sim/validatePart'
import { PARAM_PAGE_SIZE, paramNames } from './partParams'
import { addNewPart, setLinkMesh } from '../controller/partAuthoring'
import { shippedAssetBytes, warmShippedAssets } from '../parts/shippedAssetCache'
import { partSourceInFolder } from '../project/projectFolderSync'
import type { SdkPart } from '../../core/types'
import { URDF_TOOL_AXES } from '../../core/urdfToolAxis'
import { runImportRobot } from './robotAgentTools'
import {
  AGENT_LABEL,
  AgentToolError,
  assertEditable,
  knownPackages,
  optBool,
  optNum,
  optObj,
  optStr,
  optVec3,
  round,
  str,
  type AgentTool,
  type AgentToolContext,
} from './toolKit'
import { withoutLocalizedNames } from '../../core/parts/partLocales'

/** Manifest fields the app writes itself, which an agent never sets: the id is the part's identity, assets come in
 *  through import_asset, and origin / sdk are the app's records of where a copy came from. */
const APP_OWNED = ['id', 'assets', 'origin', 'sdk'] as const

const BEHAVIOR_SCHEMA = {
  type: 'string',
  description: 'OIP Script (oip Name { ... }). JavaScript (definePart) is refused unless the part `id` names is already JavaScript.',
}

/** JavaScript is accepted only as an edit of a part that is already JavaScript. `base` is that part, null for a new one. */
function refuseNewJavaScript(behavior: string, base: PartPackage | null): void {
  if (isOipScript(behavior) || (base && !isOipScript(base.behavior))) return
  throw new AgentToolError(
    `${base ? `'${base.name}' is written in OIP Script, and this behavior is not` : "a new part's behavior must be OIP Script"}: start it with 'oip Name {'. ` +
      'The JavaScript SDK (definePart) is frozen. Read get_part_sdk({ capabilities: "oip" }) and start from get_part_sdk({ example: "cycle-counter" }).' +
      (base ? '' : " To change an existing JavaScript part, pass its 'id'."),
  )
}

function packageOrRefuse(ctx: AgentToolContext, id: string): PartPackage {
  // the registry first: it holds this project's version of a built-in, which the app's own copy would hide
  const pkg = getPackage(id) ?? knownPackages(ctx.store).find((p) => p.id === id)
  if (!pkg) throw new AgentToolError(`no part definition '${id}' (get_catalog lists them; get_scene shows which one a placed part uses)`)
  return pkg
}

/** A manifest as an agent reads it: embedded model bytes summarized, not inlined (one GLB can be megabytes). */
function readableManifest(pkg: PartPackage): Record<string, unknown> {
  const { assets, thumbnail: _thumbnail, ...rest } = manifestOfPackage(pkg)
  return { ...rest, ...(assets ? { assets: assets.map(({ data, ...a }) => ({ ...a, ...(data !== undefined ? { bytes: Math.round((data.length * 3) / 4) } : {}) })) } : {}) }
}

/** The extent of a part placed at its default params, in metres: what snapping, placement and the Inspector see. */
function footprintOf(pkg: PartPackage): Record<string, number> {
  const f = partFootprint(createSdkPart(pkg, '__footprint', [0, 0, 0], 0))
  return { length: round(f.hx * 2), width: round(f.hz * 2), bottom: round(f.y0), top: round(f.y1), ...(f.cx ? { centreX: round(f.cx) } : {}), ...(f.cz ? { centreZ: round(f.cz) } : {}) }
}

interface Checked {
  pkg: PartPackage | null
  schema: SchemaProblem[]
  diagnostics: PartDiagnostic[]
}

/** The schema check (fields the app would ignore) and the bake (the app's own validator) for one draft. */
async function checkDraft(manifest: PackageManifest, behavior: string): Promise<Checked> {
  const schema = (await import('../../../packages/part-sdk/manifest.schema.json')).default as Record<string, unknown>
  const problems = checkManifestAgainst(manifest, schema)
  if (isOipScript(behavior)) {
    try {
      await prepareScriptCompiler()
    } catch (e) {
      const message = `Could not load the OIP Script compiler. ${e instanceof Error ? e.message : String(e)}`
      return { pkg: null, schema: problems, diagnostics: [{ kind: 'load', message }] }
    }
  } else {
    try {
      await prepareLegacyJsCompat()
    } catch (e) {
      const message = `Could not load legacy JS part support. ${e instanceof Error ? e.message : String(e)}`
      return { pkg: null, schema: problems, diagnostics: [{ kind: 'load', message }] }
    }
  }
  try {
    const r = validatePart(manifest, behavior)
    return { pkg: r.ok && r.package ? r.package : null, schema: problems, diagnostics: r.diagnostics }
  } catch (e) {
    // the bake reads a manifest of the schema's shape, and throws on one that is not (a link with no shape)
    const message = `the manifest could not be built${problems.length > 0 ? ' (see the schema problems)' : ''}: ${e instanceof Error ? e.message : String(e)}`
    return { pkg: null, schema: problems, diagnostics: [{ kind: 'package', message }] }
  }
}

/**
 * What core's partAdvice says of a part that bakes, as check-part prints it: the mistakes that load and then do
 * nothing, each with its fix, and where the model and colliders sit against the footprint. A model the app ships is
 * fetched first (shippedAssetCache.ts), since the measure reads its bytes; one that cannot be read is left out of it.
 * `loads` are the cargo the part is made for, [length, width, height] (m), which its lanes are judged for.
 */
async function adviceOf(pkg: PartPackage, withFootprint = false, loads: readonly (readonly [number, number, number])[] = []): Promise<Record<string, unknown>> {
  await warmShippedAssets([pkg])
  const a = partAdvice(pkg, (asset) => (asset.data !== undefined ? base64ToBytes(asset.data) : (asset.sha256 !== undefined ? shippedAssetBytes(asset.sha256) : undefined) ?? null), loads)
  // a draft is not registered, so its footprint comes from the advice, in footprintOf's shape
  const f = withFootprint ? a.footprint : undefined
  const mid = (r: [number, number]): number => round((r[0] + r[1]) / 2)
  return {
    ...(f ? { footprint: { length: round(f.x[1] - f.x[0]), width: round(f.z[1] - f.z[0]), bottom: f.y[0], top: f.y[1], ...(mid(f.x) ? { centreX: mid(f.x) } : {}), ...(mid(f.z) ? { centreZ: mid(f.z) } : {}) } } : {}),
    ...(a.warnings.length > 0 ? { warnings: a.warnings } : {}),
    ...(a.notes.length > 0 ? { notes: a.notes.map((n) => n.text) } : {}),
    ...(a.measured ? { measured: a.measured } : {}),
  }
}

function refuseUnlessClean(c: Checked, what: string): PartPackage {
  if (c.pkg && c.schema.length === 0) return c.pkg
  const lines = [
    ...c.schema.map((p) => `schema ${p.path}: ${p.message}`),
    ...c.diagnostics.map((d) => `${d.kind}${d.code ? ` [${d.code}]` : ''}${d.line !== undefined ? ` (line ${d.line}${d.column !== undefined ? `:${d.column}` : ''})` : ''}: ${d.message}`),
  ]
  throw new AgentToolError(`${what} was not kept:\n${lines.map((l) => `- ${l}`).join('\n')}`)
}

function manifestPatch(args: Record<string, unknown>): Partial<PackageManifest> {
  const patch = optObj(args, 'manifest') ?? {}
  const owned = APP_OWNED.filter((k) => k in patch)
  if (owned.length > 0) throw new AgentToolError(`the manifest's ${owned.map((k) => `'${k}'`).join(', ')} ${owned.length === 1 ? 'is' : 'are'} the app's to write (import_asset adds a model)`)
  return patch as Partial<PackageManifest>
}

function slug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'part'
}

// ── the SDK ─────────────────────────────────────────────────────────────────────────────────────────

/** `##` / `###` headings of a markdown text, with their line index and depth. */
function headings(lines: readonly string[]): { at: number; depth: number; title: string }[] {
  const out: { at: number; depth: number; title: string }[] = []
  let fenced = false
  lines.forEach((l, at) => {
    if (l.startsWith('```')) fenced = !fenced
    const m = !fenced && /^(#{2,3}) (.+)$/.exec(l)
    if (m) out.push({ at, depth: m[1]!.length, title: m[2]!.trim() })
  })
  return out
}

/** The declaration of `symbol` in a .d.ts text with its doc comment, or null. */
function declarationOf(text: string, symbol: string): string | null {
  const lines = text.split('\n')
  const head = new RegExp(`^\\s*(export\\s+)?(declare\\s+)?(interface|type|function|const|class|namespace)\\s+${symbol.replace(/[^A-Za-z0-9_$]/g, '')}\\b`)
  const start = lines.findIndex((l) => head.test(l))
  if (start < 0) return null
  let from = start
  if (lines[from - 1]?.trim().endsWith('*/')) while (from > 0 && !lines[from]!.trim().startsWith('/**')) from--
  let depth = 0
  let end = start
  for (; end < lines.length; end++) {
    for (const ch of lines[end]!) depth += ch === '{' ? 1 : ch === '}' ? -1 : 0
    if (depth <= 0 && (lines[end]!.includes('}') || lines[end]!.trimEnd().endsWith(';') || !lines[end]!.includes('{'))) break
  }
  return lines.slice(from, end + 1).join('\n')
}

/** One member of an interface declaration: its lines in the declaration (doc comment included) and the doc's first sentence. */
interface SdkMember {
  name: string
  from: number
  to: number
  summary: string
}

/** The members of an interface in a .d.ts declaration's text (as {@link declarationOf} returns it), in order. */
function membersOf(decl: string): SdkMember[] {
  const lines = decl.split('\n')
  const head = lines.findIndex((l) => /^\s*(export\s+)?(declare\s+)?interface\s/.test(l))
  if (head < 0) return []
  const out: SdkMember[] = []
  let depth = 0
  let inComment = false
  let doc: number | null = null
  let open: { name: string; from: number } | null = null
  for (let i = head; i < lines.length; i++) {
    const t = lines[i]!.trim()
    if (inComment) {
      if (t.includes('*/')) inComment = false
      continue
    }
    if (t.startsWith('/*')) {
      if (depth === 1 && !open && doc === null) doc = i
      if (!t.includes('*/')) inComment = true
      continue
    }
    if (t === '' || t.startsWith('//')) continue
    if (depth === 1 && !open) {
      const m = /^(?:readonly\s+)?([A-Za-z_$][\w$]*)\??\s*[(:<]/.exec(t)
      if (m) open = { name: m[1]!, from: doc ?? i }
      doc = null
    }
    for (const ch of t) depth += '{(['.includes(ch) ? 1 : '})]'.includes(ch) ? -1 : 0
    if (open && depth === 1) {
      const comment = lines.slice(open.from, i).join(' ').replace(/\/\*\*|\*\/|^\s*\*|\s\*\s/g, ' ').replace(/\s+/g, ' ').trim()
      const sentence = /^(.*?[.:])(\s|$)/.exec(comment)?.[1] ?? comment
      out.push({ name: open.name, from: open.from, to: i, summary: sentence.length > 140 ? `${sentence.slice(0, 137)}...` : sentence })
      open = null
    }
    if (depth <= 0 && i > head) break
  }
  return out
}

/** A declaration longer than this is answered with its member list, since a client cuts a longer result. */
const SDK_DECLARATION_MAX = 12000

const SDK_FILES = async (): Promise<(readonly [string, string])[]> => {
  const [index, manifest, global] = await Promise.all([
    import('../../../packages/part-sdk/index.d.ts?raw'),
    import('../../../packages/part-sdk/manifest.d.ts?raw'),
    import('../../../packages/part-sdk/global.d.ts?raw'),
  ])
  return [['index.d.ts', index.default], ['manifest.d.ts', manifest.default], ['global.d.ts', global.default]] as const
}

/** get_part_sdk's `symbol`: a declaration, one member of one (`PartContext.setJoint`), or a bare member name. */
async function sdkSymbol(asked: string): Promise<string> {
  const [owner = '', member] = asked.split('.').map((s) => s.replace(/[^A-Za-z0-9_$]/g, ''))
  const files = await SDK_FILES()
  const lookup = (name: string): { file: string; decl: string } | null => {
    for (const [file, text] of files) {
      const decl = declarationOf(text, name)
      if (decl) return { file, decl }
    }
    return null
  }
  const memberText = (decl: string, ms: readonly SdkMember[]): string => ms.map((m) => decl.split('\n').slice(m.from, m.to + 1).join('\n')).join('\n')
  const found = owner ? lookup(owner) : null
  if (found && member) {
    const all = membersOf(found.decl)
    const hits = all.filter((m) => m.name === member)
    if (hits.length === 0) throw new AgentToolError(`${owner} has no member '${member}' (it has: ${[...new Set(all.map((m) => m.name))].join(', ') || 'none'})`)
    return `// @oip/part-sdk ${found.file}, ${owner}.${member}\n${memberText(found.decl, hits)}`
  }
  if (found) {
    if (found.decl.length <= SDK_DECLARATION_MAX) return `// @oip/part-sdk ${found.file}\n${found.decl}`
    const all = membersOf(found.decl)
    if (all.length === 0) return `// @oip/part-sdk ${found.file}\n${found.decl.slice(0, SDK_DECLARATION_MAX)}\n// ... (cut at ${SDK_DECLARATION_MAX} characters)`
    const seen = new Set<string>()
    const rows = all.filter((m) => !seen.has(m.name) && seen.add(m.name)).map((m) => `  ${m.name}${m.summary ? `: ${m.summary}` : ''}`)
    return [
      `// @oip/part-sdk ${found.file}`,
      `// ${owner} is ${found.decl.length} characters, so this is its member list. Read one with symbol '${owner}.<member>'.`,
      ...rows,
    ].join('\n')
  }
  // not a declaration: a member of some interface, asked for by its own name
  const wanted = member ?? owner
  const owners: string[] = []
  for (const [file, text] of files) {
    for (const m of text.matchAll(/^\s*(?:export\s+)?(?:declare\s+)?interface\s+([A-Za-z_$][\w$]*)/gm)) {
      const decl = declarationOf(text, m[1]!)
      const hits = decl ? membersOf(decl).filter((x) => x.name === wanted) : []
      if (decl && hits.length > 0) owners.push(`// @oip/part-sdk ${file}, ${m[1]}.${wanted}\n${memberText(decl, hits)}`)
    }
  }
  if (owners.length > 0) return owners.slice(0, 6).join('\n\n')
  throw new AgentToolError(`no declaration or member named '${asked}' in the Part SDK (definePart, PartContext and the manifest types are the usual entry points)`)
}

/** The order to make a part in (the make-a-part skill's procedure), for a client that has no skills. */
const PART_PROCEDURE = [
  'A part is done when it loads, sits where it should, and a test in a scene shows it doing its job.',
  '1. Write new parts in OIP Script. Put fixed geometry in the manifest. Read get_part_sdk({ capabilities: "oip" }) and start from get_part_sdk({ example: "cycle-counter" }).',
  'See array-io for 10,000 eye/lamp pairs with a shared reset and per-lane feedback and snippets.laneCounter in the capabilities for a record per lane. Use accumulation-conveyor for a sensor and drive, diffuse-sensor for a beam and blade-stop for a joint.',
  'Build rig links in geometry (profile-rail, shelf-rack). Build procedural visual meshes in draw (roller-conveyor, belt-transfer). Check draw.commands, draw.paths and draw.limits. The roller example also covers typed functions and 3D math.',
  'The JavaScript definePart SDK is frozen. Existing JavaScript parts run in compatibility mode until support ends on ' + JS_PARTS_END + '. When migrating one to OIP Script, keep the same parameters and tag names, check with check_part, and prove parity with run_test.',
  '2. check_part every draft. Pass the example manifest, behavior and sequence to verify its outputs. For named OIP Script controllers and legacy JavaScript callbacks omit sequence and use run_test after placement. Declare params and tag directions and types in the behavior.',
  '3. Look at it: place with apply_edits (op="add"), then capture_view from iso and top. Check the model sits inside the footprint and the part faces the flow.',
  '4. Prove it in a scene: run_test a spec that fails without the part doing its job, confirm it fails with the input withheld, then manage_test({ action: "save" }).',
  'Read and change a large part by its pieces: get_catalog({ id, source, lines }), save_part_definition with behaviorEdits, links and joints.',
]

/** The no-argument answer names a guide section longer than this with its size, so an agent asks for a part of it. */
const SDK_SECTION_LARGE = 15000

export const getPartSdk: AgentTool = {
  name: 'get_part_sdk',
  description:
    'Read Part SDK docs and OIP Script specs: capabilities="oip" for syntax/limits/examples, example="<key>" for a working manifest+behavior+sequence, ' +
    'section for an authoring-guide section (omit args for TOC), or symbol for a TypeScript SDK declaration or member.',
  inputSchema: {
    type: 'object',
    properties: {
      section: { type: 'string' }, symbol: { type: 'string' },
      capabilities: { type: 'string', enum: ['oip'] },
      example: { type: 'string', description: 'example key from capabilities="oip"' },
    },
    additionalProperties: false,
  },
  run: async (_ctx, args) => {
    const section = optStr(args, 'section')?.trim()
    const symbol = optStr(args, 'symbol')?.trim()
    const capabilities = optStr(args, 'capabilities')
    const example = optStr(args, 'example')
    if (capabilities !== undefined || example !== undefined) {
      if (section || symbol || (example !== undefined && capabilities !== undefined))
        throw new AgentToolError('Request only one of capabilities, example, section or symbol.')
      if (capabilities !== undefined && capabilities !== 'oip') throw new AgentToolError('Use capabilities="oip".')
      const { oipScriptGuide, oipScriptExample } = await import('./oipScriptGuide')
      return example === undefined ? oipScriptGuide() : oipScriptExample(example)
    }
    if (symbol) return sdkSymbol(symbol)
    const guide = (await import('../../../docs/part-authoring-guide.md?raw')).default
    const lines = guide.split('\n')
    const heads = headings(lines)
    const sizeOf = (i: number): number => {
      const end = heads.slice(i + 1).find((n) => n.depth <= heads[i]!.depth)
      return lines.slice(heads[i]!.at, end ? end.at : lines.length).join('\n').length
    }
    if (!section) {
      const large = Object.fromEntries(heads.map((h, i) => [h.title, sizeOf(i)] as const).filter(([, n]) => n > SDK_SECTION_LARGE))
      return {
        guide: 'docs/part-authoring-guide.md',
        sections: heads.map((h) => `${h.depth === 3 ? '  ' : ''}${h.title}`),
        // characters: one of these is better read a sub-section at a time
        large,
        next: 'Read get_part_sdk({ capabilities: "oip" }) for OIP Script or get_part_sdk({ section }) for a guide section.',
        procedure: PART_PROCEDURE,
      }
    }
    const q = section.toLowerCase().replace(/^#+\s*/, '')
    const i = heads.findIndex((h) => h.title.toLowerCase() === q)
    const hit = i >= 0 ? i : heads.findIndex((h) => h.title.toLowerCase().includes(q))
    if (hit < 0) throw new AgentToolError(`no section matching '${section}'. The sections are:\n${heads.map((h) => h.title).join('\n')}`)
    const h = heads[hit]!
    const next = heads.slice(hit + 1).find((n) => n.depth <= h.depth)
    return lines.slice(h.at, next ? next.at : lines.length).join('\n')
  },
}

// ── reading and checking ───────────────────────────────────────────────────────────────────────────

/** Read a part definition's manifest, behavior script (or line slice) and outline. Used by get_catalog({ id, source }). */
export function readPartSource(ctx: AgentToolContext, id: string, which: string | undefined, lines: unknown): unknown {
  const pkg = packageOrRefuse(ctx, id)
  if (which !== undefined && !['auto', 'outline', 'manifest', 'behavior', 'all'].includes(which)) throw new AgentToolError("'source' must be one of: auto, outline, manifest, behavior, all")
  if (lines !== undefined && which !== 'behavior') throw new AgentToolError("'lines' goes with source: 'behavior'")
  if (which === 'behavior') return behaviorLines(pkg.behavior, lines)
  const manifest = readableManifest(pkg)
  if (which === 'manifest') return manifest
  const s = ctx.store.getState()
  const builtIn = s.bundledPackages.some((p) => p.id === pkg.id)
  const inLibrary = s.userPackages.some((p) => p.id === pkg.id)
  const size = pkg.behavior.length + JSON.stringify(manifest.geometry ?? null).length
  const outline = which === 'outline' || ((which === undefined || which === 'auto') && (size > SOURCE_WHOLE_MAX || Object.keys(pkg.params).length > PARAM_PAGE_SIZE))
  return {
    id: pkg.id,
    name: pkg.name,
    kind: builtIn ? (inLibrary ? "this project's version of a built-in" : 'built-in (an edit makes this project\'s own version)') : inLibrary ? "this project's part" : 'embedded in the scene',
    ...(outline
      ? {
          outline: `the geometry and the script are ${size} characters, so they are outlined here. source: 'behavior' reads the script (lines: [from, to] for a piece of it), source: 'manifest' the whole manifest.`,
          manifest: { ...manifest, geometry: geometryOutline(pkg) },
          behavior: { lines: pkg.behavior.split('\n').length, characters: pkg.behavior.length },
        }
      : { manifest, behavior: pkg.behavior }),
    ...(outline ? paramNames(pkg) : { params: pkg.params }),
    footprint: footprintOf(pkg),
    placed: s.scene.parts.filter((p) => p.type === 'part' && (p as SdkPart).packageId === pkg.id).map((p) => p.id),
    ...partJsOf(pkg.id),
  }
}

/** Inline the source when the parameter list fits one page and the geometry and script fit this many characters. */
const SOURCE_WHOLE_MAX = 24000

/** The script, or its lines `from` to `to` (1-based, inclusive), as plain text. */
function behaviorLines(behavior: string, range: unknown): string {
  if (range === undefined) return behavior
  if (!Array.isArray(range) || range.length !== 2 || !range.every((n) => Number.isInteger(n) && n >= 1) || range[1] < range[0]) {
    throw new AgentToolError("'lines' must be [from, to], whole numbers from 1 with to >= from")
  }
  const lines = behavior.split('\n')
  if (range[0] > lines.length) throw new AgentToolError(`the script has ${lines.length} lines`)
  return lines.slice(range[0] - 1, range[1]).join('\n')
}

/** A geometry by its names: what an agent needs to pick the link or joint to read or change. */
function geometryOutline(pkg: PartPackage): Record<string, unknown> {
  const g = pkg.geometry
  if (g.kind !== 'rig') return { kind: g.kind }
  const marks = (l: RigLink): string => [l.shape.kind, l.parent ? `under ${l.parent}` : '', l.beam ? 'beam' : '', l.zone ? 'zone' : '',
    pkg.scriptLinks?.includes(l.name) ? 'edit in behavior.oips' : ''].filter(Boolean).join(', ')
  return {
    kind: 'rig',
    links: g.links.map((l) => `${l.name} (${marks(l)})`),
    joints: g.joints.map((j) => `${j.name} (${j.type}, drives ${j.link})`),
    ...(g.bounds ? { bounds: g.bounds } : {}),
  }
}

// ── a change given as its pieces ───────────────────────────────────────────────────────────────────

/**
 * `behaviorEdits` applied to `text`: each `{ old, new }` replaces the one place `old` occurs. A big script changes by
 * the lines that differ, where `behavior` would send all of it back. Undefined when the call gives none.
 */
function editedBehavior(text: string | undefined, args: Record<string, unknown>): string | undefined {
  const edits = args.behaviorEdits
  if (edits === undefined) return undefined
  if (args.behavior !== undefined) throw new AgentToolError("give 'behavior' (the whole script) or 'behaviorEdits' (changes to it), not both")
  if (text === undefined) throw new AgentToolError("'behaviorEdits' changes an existing part's script: give its 'id'")
  if (!Array.isArray(edits) || edits.length === 0) throw new AgentToolError("'behaviorEdits' must be a non-empty array of { old, new }")
  let out = text
  edits.forEach((e: unknown, i) => {
    const { old, new: next } = (typeof e === 'object' && e !== null ? e : {}) as { old?: unknown; new?: unknown }
    if (typeof old !== 'string' || old === '' || typeof next !== 'string') throw new AgentToolError(`behaviorEdits[${i}] needs 'old' (text of the script, not empty) and 'new'`)
    // a script saved on Windows may hold CRLF, which an `old` copied through a client rarely does
    const find = out.includes(old) || !out.includes('\r\n') ? old : old.replace(/\r?\n/g, '\r\n')
    const count = out.split(find).length - 1
    if (count === 0) throw new AgentToolError(`behaviorEdits[${i}].old is not in the script: copy it exactly, with its indentation (get_catalog id + source: 'behavior')`)
    if (count > 1) throw new AgentToolError(`behaviorEdits[${i}].old occurs ${count} times in the script: include more of the text around it, so it names one place`)
    out = out.replace(find, () => (find === old ? next : next.replace(/\r?\n/g, '\r\n')))
  })
  return out
}

/**
 * `links` and `joints` merged into a rig by name: a field given replaces that field of the link or joint, null drops
 * it, and a name the rig lacks adds a new one. A rig of many links changes by the link that differs. Undefined when
 * the call gives neither.
 */
function patchedGeometry(pkg: PartPackage | null, args: Record<string, unknown>, manifestGiven: Partial<PackageManifest>): PartPackageGeometry | undefined {
  if (args.links === undefined && args.joints === undefined) return undefined
  if ('geometry' in manifestGiven) throw new AgentToolError("give 'manifest.geometry' (the whole geometry) or 'links' / 'joints' (changes to it), not both")
  if (!pkg) throw new AgentToolError("'links' and 'joints' change an existing part's rig: give its 'id'")
  try {
    return mergeRigEdits(manifestGeometry(pkg), { links: args.links, joints: args.joints }, pkg.scriptLinks)
  } catch (e) {
    if (e instanceof RigMergeError) throw new AgentToolError(e.message)
    throw e
  }
}

/** The properties check_part and save_part_definition share for a change given as its pieces. */
const PIECE_PROPERTIES = {
  behaviorEdits: {
    type: 'array',
    description: 'changes to the script, in place of `behavior`: each `old` is text that occurs once in it, replaced by `new`',
    items: { type: 'object', properties: { old: { type: 'string' }, new: { type: 'string' } }, required: ['old', 'new'], additionalProperties: false },
  },
  links: { type: 'array', description: "rig links to change, by `name`: a field given replaces that link's field, null drops it; a new name adds a link", items: { type: 'object' } },
  joints: { type: 'array', description: 'rig joints to change, by `name`, as `links`', items: { type: 'object' } },
} as const

/**
 * get_catalog's `partJs` for a part the project folder builds from a part.js: its text, and how to build it. The
 * manifest and behavior above are then that build's output.
 */
function partJsOf(id: string): { partJs?: { path: string; source: string; build: string; note: string } } {
  const src = partSourceInFolder(id)
  if (!src) return {}
  const dir = src.path.slice(0, -'/part.js'.length)
  return {
    partJs: {
      path: src.path,
      source: src.text,
      build: `npm run build-parts -- "${src.root.replace(/\\/g, '/')}/${dir}"`,
      note:
        'this part is built from part.js: the manifest and behavior are its output. To change it, edit part.js in the ' +
        'project folder, run the build on that folder (in an oip-web checkout), then sync_folder. save_part_definition ' +
        'changes the output only, and the next build refuses to overwrite it until the change is also in part.js.',
    },
  }
}

export const checkPart: AgentTool = {
  name: 'check_part',
  description:
    'Validate a draft part without saving it (manifest schema, OIP Script or JS compile, rig advice and footprint). ' +
    'Start from an existing id (with behaviorEdits/links/joints) or supply manifest+behavior; pass sequence to run component checkpoints and load [l,w,h] for lane clearance.',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'existing part id to start from' },
      manifest: { type: 'object', description: 'manifest fields to set or override' },
      behavior: BEHAVIOR_SCHEMA,
      sequence: {
        type: 'array', minItems: 1,
        description: 'checkpoint test sequence for OIP Script logic, passive rig links or declarative components',
        items: {
          type: 'object', additionalProperties: false,
          properties: {
            params: { type: 'object' }, inputs: { type: 'object' },
            steps: { type: 'integer', minimum: 1 }, expect: { type: 'object' },
          },
        },
      },
      load: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3, description: 'target cargo size [length, width, height] in m' },
      ...PIECE_PROPERTIES,
    },
    additionalProperties: false,
  },
  run: async (ctx, args) => {
    const load = optVec3(args, 'load')
    if (load && !load.every((v) => v > 0)) throw new AgentToolError("'load' must be [length, width, height], each more than 0 (m)")
    const id = optStr(args, 'id')
    const base = id ? packageOrRefuse(ctx, id) : null
    const patch = optObj(args, 'manifest') ?? {}
    const behavior = editedBehavior(base?.behavior, args) ?? optStr(args, 'behavior') ?? base?.behavior
    if (behavior === undefined) throw new AgentToolError("give 'behavior' (or an 'id' to start from)")
    refuseNewJavaScript(behavior, base)
    const geometry = patchedGeometry(base, args, patch)
    const manifest = { id: 'user.draft', name: 'Draft', ...(base ? manifestOfPackage(base) : {}), ...patch, ...(geometry ? { geometry } : {}) } as PackageManifest
    if (!manifest.geometry) throw new AgentToolError("a new part's manifest needs 'geometry' (get_part_sdk section 'Code or a model? Decide first')")
    const c = await checkDraft(manifest, behavior)
    const valid = c.pkg !== null && c.schema.length === 0
    const test = valid && args.sequence !== undefined
      ? await (await import('./checkSequence')).checkSequence(c.pkg!, args.sequence)
      : undefined
    return {
      ok: valid && !test?.failures.length && !test?.omitted,
      ...(test ? { test } : {}),
      ...(c.schema.length > 0 ? { schema: c.schema } : {}),
      ...(c.diagnostics.length > 0 ? { diagnostics: c.diagnostics } : {}),
      ...(c.pkg ? { ...paramNames(c.pkg), ...(await adviceOf(c.pkg, true, load ? [load] : [])) } : {}),
    }
  },
}

// ── authoring ──────────────────────────────────────────────────────────────────────────────────────

export const savePartDefinition: AgentTool = {
  name: 'save_part_definition',
  description:
    'Create a new part definition (omit id or pass create=true, requires name) or edit/fork an existing one (pass id with behavior/behaviorEdits, manifest, links or joints; one undo step). Validated like check_part.',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'existing part id to edit/fork, or new id with create=true' },
      create: { type: 'boolean', description: 'set true when creating a new part with an explicit id' },
      name: { type: 'string', description: 'required when creating a new part' },
      category: { type: 'string' },
      manifest: { type: 'object' },
      behavior: BEHAVIOR_SCHEMA,
      ...PIECE_PROPERTIES,
    },
    additionalProperties: false,
  },
  run: async (ctx, args) => {
    assertEditable(ctx.store)
    const idArg = optStr(args, 'id')?.trim()
    const creating = idArg === undefined || optBool(args, 'create') === true
    if (creating) {
      if (args.behaviorEdits !== undefined || args.links !== undefined || args.joints !== undefined) {
        throw new AgentToolError("'behaviorEdits', 'links' and 'joints' edit an existing part: omit create and pass its 'id'")
      }
      const name = str(args, 'name').trim()
      const patch = manifestPatch(args)
      const behavior = optStr(args, 'behavior') ?? EMPTY_OIP_PART
      refuseNewJavaScript(behavior, null)
      let id = idArg
      if (id !== undefined) {
        if (hasPackage(id)) throw new AgentToolError(`'${id}' already exists: omit create to edit it`)
      } else {
        const stem = `user.${slug(name)}`
        const own = partIdSuffix()
        id = `${stem}${own}`
        for (let n = 2; hasPackage(id); n++) id = `${stem}-${n}${own}`
      }
      const category = optStr(args, 'category') ?? patch.category
      const manifest: PackageManifest = {
        geometry: { kind: 'rig', links: [{ name: 'body', shape: { kind: 'box', size: [0.6, 0.6, 0.6] }, offset: [0, 0.3, 0] }], joints: [] },
        ...patch,
        id,
        name,
        ...(category !== undefined ? { category } : {}),
      }
      const pkg = refuseUnlessClean(await checkDraft(manifest, behavior), `'${name}'`)
      registerPackage(pkg, true)
      ctx.store.addUserPackage(pkg)
      return { id: pkg.id, name: pkg.name, ...paramNames(pkg), footprint: footprintOf(pkg), ...(await adviceOf(pkg)) }
    }
    const pkg = packageOrRefuse(ctx, idArg!)
    const patch = manifestPatch(args)
    const topName = optStr(args, 'name')?.trim()
    const topCat = optStr(args, 'category')
    const mergedPatch: Partial<PackageManifest> = { ...patch, ...(topName ? { name: topName } : {}), ...(topCat !== undefined ? { category: topCat } : {}) }
    const behavior = editedBehavior(pkg.behavior, args) ?? optStr(args, 'behavior')
    if (behavior !== undefined) refuseNewJavaScript(behavior, pkg)
    const geometry = patchedGeometry(pkg, args, mergedPatch)
    if (behavior === undefined && Object.keys(mergedPatch).length === 0 && !geometry) {
      throw new AgentToolError("give a change: 'behavior' or 'behaviorEdits', 'manifest', 'links' or 'joints'")
    }
    // a new name leaves the old name's translations behind, unless the edit brings its own
    const renamed = mergedPatch.name !== undefined && mergedPatch.name !== pkg.name
    const next = refuseUnlessClean(await checkDraft({ ...manifestOfPackage(renamed ? withoutLocalizedNames(pkg) : pkg), ...mergedPatch, ...(geometry ? { geometry } : {}) }, behavior ?? pkg.behavior), `the change to '${pkg.name}'`)
    const wasLibrary = ctx.store.getState().userPackages.some((p) => p.id === pkg.id)
    ctx.store.commitPackage(`${AGENT_LABEL}: edit part ${next.name}`, next)
    const error = ctx.store.getState().packageBuildErrors[pkg.id]
    if (error) throw new AgentToolError(`the app refused the change: ${typeof error === 'string' ? error : JSON.stringify(error)}`)
    const source = partSourceInFolder(next.id)
    return {
      id: next.id,
      ...paramNames(next),
      footprint: footprintOf(next),
      placed: ctx.store.getState().scene.parts.filter((p) => p.type === 'part' && (p as SdkPart).packageId === next.id).length,
      ...(await adviceOf(next)),
      ...(wasLibrary ? {} : { note: 'this project now has its own version of this part' }),
      ...(source
        ? {
            warning:
              `this part is built from ${source.path}, and this edit changed only its build output (manifest.json, ` +
              'behavior.js). Copy the change into part.js, or the next build-parts refuses to overwrite it (--force throws it away).',
          }
        : {}),
    }
  },
}

/**
 * Where the model a link now draws sits in the part's frame (its GLB box placed at the link's rest pose, as
 * check-part measures it), and a hint when the declared footprint, which placement and snapping use, is far from it:
 * the model sticks out of it, or a one-link part's footprint is much bigger than its model.
 */
function modelFit(pkg: PartPackage, linkName: string, glb: Uint8Array): { model: Record<string, number[]>; hint?: string } | null {
  if (pkg.geometry.kind !== 'rig') return null
  const link = pkg.geometry.links.find((l) => l.name === linkName)
  if (!link || link.shape.kind !== 'mesh') return null
  let local: ReturnType<typeof meshLinkBox>
  try {
    local = meshLinkBox(parseGlb(glb).json, { ...link.shape, drawnElsewhere: drawnElsewhere(pkg.geometry.links, link) })
  } catch {
    return null
  }
  const defaults = Object.fromEntries(Object.entries(pkg.params ?? {}).map(([k, spec]) => [k, spec.default])) as RigParams
  const pose = rigWorldPoses(pkg.geometry, {}, undefined, 1, defaults).get(linkName)
  if (!local || !pose) return null
  const placed = emptyBox()
  for (let i = 0; i < 8; i++) {
    const c = qApply(pose.quat, [i & 1 ? local.max[0]! : local.min[0]!, i & 2 ? local.max[1]! : local.min[1]!, i & 4 ? local.max[2]! : local.min[2]!])
    growBox(placed, [c[0] + pose.pos[0], c[1] + pose.pos[1], c[2] + pose.pos[2]])
  }
  const f = partFootprint(createSdkPart(pkg, '__footprint', [0, 0, 0], 0))
  const fp = { min: [(f.cx ?? 0) - f.hx, f.y0, (f.cz ?? 0) - f.hz], max: [(f.cx ?? 0) + f.hx, f.y1, (f.cz ?? 0) + f.hz] }
  const model = { min: placed.min.map(round), max: placed.max.map(round) }
  const size = (b: { min: number[]; max: number[] }): number[] => [0, 1, 2].map((k) => round(b.max[k]! - b.min[k]!))
  const tol = 0.02
  const outside = [0, 1, 2].some((k) => placed.min[k]! < fp.min[k]! - tol || placed.max[k]! > fp.max[k]! + tol)
  const loose = pkg.geometry.links.length === 1 && [0, 1, 2].some((k) => size(fp)[k]! - size(placed)[k]! > Math.max(0.05, 0.25 * size(placed)[k]!))
  if (!outside && !loose) return { model }
  const span = (b: { min: number[]; max: number[] }): string => `x ${round(b.min[0]!)}..${round(b.max[0]!)}, y ${round(b.min[1]!)}..${round(b.max[1]!)}, z ${round(b.min[2]!)}..${round(b.max[2]!)}`
  return {
    model,
    hint:
      `the model spans ${span(placed)} m in the part's frame but the footprint is ${span(fp)} m` +
      `${outside ? ' (the model sticks out of it)' : ' (much bigger than the model)'}. Placement and snapping use the footprint: ` +
      'set geometry.bounds { length, width, top, bottom, centerX, centerZ } with save_part_definition (get_part_sdk symbol PartBounds)' +
      `${placed.min[1]! > tol ? `, and the link's offset if the model should stand on the floor (its underside is at y ${round(placed.min[1]!)})` : ''}`,
  }
}

/** import_asset with no part named: a sim-ready GLB as a new part of its own (editor/parts/simReadyImport.ts). */
async function importSimReadyPart(ctx: AgentToolContext, readModel: NonNullable<NonNullable<AgentToolContext['shell']>['readModel']>, path: string): Promise<Record<string, unknown>> {
  if (!/\.glb$/i.test(path)) throw new AgentToolError('only a sim-ready .glb makes a part of its own; for any other model give id and link')
  const file = await readModel(path)
  if ('error' in file) throw new AgentToolError(file.error)
  const { isSimReadyGlb, simReadyImport } = await import('../parts/simReadyImport')
  if (!isSimReadyGlb(file.bytes))
    throw new AgentToolError(`${file.name} is not sim-ready (its scene has no extras.oip, docs/sim-ready-models.md): give id and link to put it on a link of a part`)
  const r = await simReadyImport(file.bytes, file.name)
  if (!r.ok) throw new AgentToolError(`${file.name} cannot be imported as written:\n${r.problems.join('\n')}`)
  const id = addNewPart(ctx.store, r.part)
  const g = r.read.geometry
  return {
    id,
    name: r.part.name,
    links: g.links.length,
    joints: g.joints.length,
    ports: r.read.ports.map((p) => p.name),
    ...(r.read.bed ? { bed: r.read.bed } : {}),
    ...(r.read.turntable ? { turntable: r.read.turntable } : {}),
    handles: r.read.handles,
    ...(r.read.notes.length ? { notes: r.read.notes } : {}),
    next: 'check_part on the part, then write its behavior with save_part_definition',
  }
}

export const importAsset: AgentTool = {
  name: 'import_asset',
  description:
    'Import a local file (desktop only): .urdf/.xacro creates a robot part (args, toolAxis); .glb/.step/.stp/.usd* attaches a mesh to a rig link (id+link) or creates a new part from a sim-ready .glb (omit id+link).',
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'absolute path to .glb, .step/.stp, .usd/.usda/.usdc/.usdz, or .urdf/.xacro' },
      id: { type: 'string', description: 'model: target package id (omit with link for a sim-ready .glb)' },
      link: { type: 'string', description: 'model: target rig link name' },
      upAxis: { type: 'string', enum: ['z', 'y'], description: 'STEP: up axis' },
      minPartMm: { type: 'number', description: 'STEP: skip solids smaller than this (default 10)' },
      detail: { type: 'string', enum: ['full', 'reduced'], description: 'USD: mesh simplification' },
      maxTextureSize: { type: 'number', enum: [512, 1024, 2048], description: 'USD: max texture px (default 1024)' },
      mergeByMaterial: { type: 'boolean', description: 'USD: merge meshes by material (default true)' },
      args: { type: 'object', additionalProperties: { type: 'string' }, description: 'xacro: arguments by name' },
      toolAxis: { type: 'string', enum: [...URDF_TOOL_AXES], description: 'URDF: flange outward axis (default "+z")' },
    },
    required: ['path'],
    additionalProperties: false,
  },
  run: async (ctx, args) => {
    const path = str(args, 'path')
    if (/\.(urdf|xacro)$/i.test(path)) {
      if (args.id !== undefined || args.link !== undefined) throw new AgentToolError('a URDF/xacro creates a new robot part: omit id and link')
      return runImportRobot(ctx, args)
    }
    assertEditable(ctx.store)
    const readModel = ctx.shell?.readModel
    if (!readModel) throw new AgentToolError('importing a model file needs the desktop app')
    if (args.id === undefined && args.link === undefined) return importSimReadyPart(ctx, readModel, path)
    if (args.id === undefined || args.link === undefined) throw new AgentToolError('give both id and link to put the model on a link, or neither to make a sim-ready .glb a new part')
    const pkg = packageOrRefuse(ctx, str(args, 'id'))
    const link = str(args, 'link')
    if (pkg.geometry.kind !== 'rig') throw new AgentToolError(`'${pkg.id}' builds its geometry in code (geometry()), so it has no links to give a model`)
    if (!pkg.geometry.links.some((l) => l.name === link)) throw new AgentToolError(`'${pkg.id}' has no link '${link}' (it has: ${pkg.geometry.links.map((l) => l.name).join(', ')})`)
    if (pkg.scriptLinks?.includes(link)) throw new AgentToolError(`Edit link '${link}' in the geometry block of behavior.oips`)
    const file = await readModel(path)
    if ('error' in file) throw new AgentToolError(file.error)
    const { DEFAULT_STEP_OPTIONS, importStep, isStepFile } = await import('../stepImport')
    let glb = file.bytes
    let stats: Record<string, unknown> | undefined
    if (isStepFile(file.name)) {
      const up = (optStr(args, 'upAxis') as StepUpAxis | undefined) ?? stepUpAxisGuess(new TextDecoder().decode(file.bytes.subarray(0, 8192))).up
      const minPartMm = optNum(args, 'minPartMm') ?? DEFAULT_STEP_OPTIONS.minPartMm
      const r = await importStep(file.bytes, { ...DEFAULT_STEP_OPTIONS, detail: 'normal', upAxis: up, minPartMm })
      if (r.stats.meshes === 0) throw new AgentToolError(`nothing to import: all ${r.stats.solids} solids in ${file.name} are smaller than ${minPartMm} mm`)
      glb = r.glb
      stats = { solids: r.stats.solids, meshes: r.stats.meshes, triangles: r.stats.triangles, size: r.stats.size.map(round), upAxis: up }
    }
    let usd: Record<string, unknown> | undefined
    const { DEFAULT_USD_OPTIONS, importUsd, isUsdFile } = await import('../usdImport')
    if (isUsdFile(file.name)) {
      const files = new Map<string, Blob>((file.files ?? [{ path: file.name, bytes: file.bytes }]).map((f) => [f.path, new Blob([f.bytes as Uint8Array<ArrayBuffer>])]))
      const detail = optStr(args, 'detail') === 'reduced' ? 'reduced' : DEFAULT_USD_OPTIONS.detail
      const maxTextureSize = optNum(args, 'maxTextureSize') ?? DEFAULT_USD_OPTIONS.maxTextureSize
      const mergeByMaterial = optBool(args, 'mergeByMaterial') ?? DEFAULT_USD_OPTIONS.mergeByMaterial
      const r = await importUsd(files, file.root ?? file.name, { detail, maxTextureSize, mergeByMaterial })
      if (r.stats.meshes === 0) throw new AgentToolError(`nothing to import: ${file.name} has no meshes this importer can read`)
      glb = r.glb
      usd = {
        parts: r.stats.parts,
        meshes: r.stats.meshes,
        triangles: r.stats.triangles,
        ...(r.stats.triangles < r.stats.sourceTriangles ? { sourceTriangles: r.stats.sourceTriangles } : {}),
        size: r.stats.size.map(round),
        images: r.stats.images,
        ...(r.stats.warnings.length ? { warnings: r.stats.warnings.slice(0, 5).map((w) => w.message) } : {}),
      }
    }
    const { warning, fitted, unreadable } = setLinkMesh({ store: ctx.store }, pkg.id, link, glb, `${AGENT_LABEL}: import model into ${pkg.name}`)
    if (unreadable) throw new AgentToolError(`${file.name} is not a model this importer can read: export it as a .glb (glTF Binary), a STEP file or a USD file`)
    const now = getPackage(pkg.id)
    const footprint = now ? footprintOf(now) : null
    const fit = now ? modelFit(now, link, glb) : null
    return {
      id: pkg.id,
      link,
      bytes: glb.length,
      ...(stats ? { step: stats } : {}),
      ...(usd ? { usd } : {}),
      // a part that is just this model was stood on the origin, given a collider and bounds of its size
      ...(fitted ? { fitted } : {}),
      ...(footprint ? { footprint } : {}),
      ...(fit ? { model: fit.model } : {}),
      ...(fit?.hint ? { boundsHint: fit.hint } : {}),
      ...(warning ? { warning } : {}),
    }
  },
}
