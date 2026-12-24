import { cargoCentreOffset, cargoPieces, cargoPiecesBounds } from '../core/cargoBody'
import type { RigParams } from '../core/rig/rigPose'
import type { CompiledPartScript } from '../core/parts/partScript'
import type { MeshPart, ParamSchema, SnapSpec, UnitLoadDecl } from '../core/parts/partApi'
import type { PackageManifest, PartPackage } from '../core/parts/partPackage'
import { checkGeometryRefs, checkParamSpecs, tagKindMismatches, undeclaredParamReads, unknownCommandNames, unknownSensingNames } from '../core/parts/partAuthoringChecks'
import { evalPartGeometry, geometryLampNames, resolvePartParams } from '../core/geometry/geometryEval'
import { PACKAGE_FORMAT, rigLampNames } from '../core/parts/partPackage'
import { ROBOT_PARAMS, type RobotDecl } from '../core/robot/robotController'
import { ROBOT_TOOL_MATERIALS } from '../core/robot/robotTools'
import { validatePartPackage, validateSnapParamRefs } from '../core/parts/partValidate'
import { canonicalOrigin, canonicalSnap } from '../core/parts/partUpgrade'
import { stampSdk } from '../core/parts/partSdk'
import { pinShippedAsset } from '../core/shippedAssets'

export type PartDiagnosticKind = 'determinism' | 'load' | 'rig' | 'package'

export interface PartDiagnostic {
  kind: PartDiagnosticKind
  message: string
  /** Stable OIP Script compiler diagnostic identifier. */
  code?: string
  /** 1-based source line, when the problem maps to a location in the behavior script */
  line?: number
  /** 1-based source column */
  column?: number
}

export interface ValidatePartResult {
  ok: boolean
  diagnostics: PartDiagnostic[]
  /** the built, validated package - present only when ok */
  package?: PartPackage
}

export interface PartDeclarations {
  componentGrips?: string[]
  componentZones?: string[]
  componentReports?: string[]
  componentBeams?: string[]
  componentLoadCells?: string[]
  componentMagazines?: string[]
  componentDecks?: string[]
  componentRows?: { row: string; belts: boolean; grips: boolean }[]
  componentVehicle?: boolean
  componentLinks?: string[]
  componentMaterials?: string[]
  joints: string[]
  grippers: string[]
  lamps: string[]
  servos: string[]
  interactive: boolean
  hasStep: boolean
  hasBoth?: boolean
  hasInit: boolean
  useParam?: string
  useLinks?: Record<string, string | true>
  snap?: SnapSpec
  unit?: UnitLoadDecl
  robot?: RobotDecl
}

/**
 * Does this behavior source name `param` in a `ctx.report` call? Lenient about the receiver (`ctx.report` / a
 * destructured `report`) and quote style. It sees a literal name only; a computed one shows on the first tick.
 */
export function reportsParam(source: string, param: string): boolean {
  return new RegExp(String.raw`\breport\s*\(\s*['"\`]${param.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"\`]\s*,`).test(source)
}

/** Shared rig, geometry, and package structural checks for both OIP Script and legacy JS parts. */
export function finishPartValidation(
  manifest: PackageManifest,
  behaviorSource: string,
  oip: CompiledPartScript | undefined,
  params: ParamSchema,
  decl: PartDeclarations,
  reports: (param: string) => boolean,
  firstGenerated: number,
  diagnostics: PartDiagnostic[],
): ValidatePartResult {
  const geo = manifest.geometry
  function missing(ref: 'beam' | 'loadCell' | 'joint' | 'lamp' | 'gripper' | 'zone' | 'servo' | 'magazine' | 'link' | 'deck' | 'row', name: string, message: string) {
    const location = oip?.targets?.[ref]?.[name]
    diagnostics.push({ kind: 'rig', message, ...(location && { code: 'unknown_' + ref, ...location }) })
  }
  for (const grip of decl.componentGrips ?? []) {
    if (geo.kind !== 'rig' || !geo.links.some(l => l.name === grip && l.grip))
      missing('gripper', grip, 'Component references an unknown grip "' + grip + '"')
  }
  for (const zone of decl.componentZones ?? []) {
    if (geo.kind !== 'rig' || !geo.links.some(l => l.name === zone && l.zone))
      missing('zone', zone, 'Component references an unknown zone "' + zone + '"')
  }
  for (const beam of decl.componentBeams ?? []) {
    if (geo.kind !== 'rig' || !geo.links.some(l => l.name === beam && l.beam))
      missing('beam', beam, 'Component references an unknown beam "' + beam + '"')
  }
  for (const link of decl.componentLoadCells ?? []) {
    if (geo.kind !== 'rig' || !geo.links.some(l => l.name === link && l.loadCell))
      missing('loadCell', link, 'Component references an unknown load cell "' + link + '"')
  }
  for (const link of decl.componentMagazines ?? []) {
    if (geo.kind !== 'rig' || !geo.links.some(l => l.name === link && l.magazine))
      missing('magazine', link, 'Component references an unknown magazine "' + link + '"')
  }
  for (const link of decl.componentDecks ?? []) {
    if (geo.kind !== 'rig' || !geo.links.some(l => l.name === link && l.conveys))
      missing('deck', link, 'Component references an unknown conveying link "' + link + '"')
  }
  if (decl.componentVehicle && geo.kind !== 'rig')
    diagnostics.push({ kind: 'rig', message: 'A vehicle needs rig geometry' })
  for (const { row: link, belts, grips } of decl.componentRows ?? []) {
    const row = geo.kind === 'rig' ? geo.links.find(l => l.name === link) : undefined
    if (geo.kind !== 'rig' || !row?.array?.posable)
      missing('row', link, 'Component references an unknown posable array "' + link + '"')
    else if (row.magazine || row.beam || row.zone || row.aim || geo.joints.some(j => j.link === link))
      missing('row', link, 'rowPose needs a posable array without a joint, magazine, beam, zone or aim: "' + link + '"')
    if (belts && row && !row.conveys) missing('row', link, 'speedFrom needs conveys: true on "' + link + '"')
    if (grips && row && !row.grip) missing('row', link, 'gripFrom needs a grip on "' + link + '"')
  }
  for (const link of decl.componentLinks ?? []) {
    if (geo.kind !== 'rig' || !geo.links.some(l => l.name === link)) missing('link', link, 'Component references an unknown link "' + link + '"')
  }
  for (const material of decl.componentMaterials ?? []) {
    if (!manifest.materials?.some(m => m.id === material))
      diagnostics.push({ kind: 'rig', message: 'Component references an unknown material "' + material + '"' })
  }
  const jointNames = geo.kind === 'rig' ? new Set(geo.joints.map((j) => j.name)) : new Set<string>()
  const linkNames = geo.kind === 'rig' ? new Set(geo.links.map((l) => l.name)) : new Set<string>()
  for (const link of new Set(oip?.meshes?.map(m => m.link))) {
    if (link && !linkNames.has(link)) diagnostics.push({ kind: 'rig', code: 'unknown_link', message: `Drawing references an unknown link "${link}"` })
  }
  const drawsMeshes = !oip || !!oip.drawing || !!oip.meshes || !!decl.robot?.tool
  // Reuse the default mesh for both lamp binding and material checks on each edit.
  const drawn = drawsMeshes ? evalPartGeometry(behaviorSource, resolvePartParams(params, {}), undefined, undefined,
    oip?.meshes ? (message, line) => diagnostics.push({ kind: 'package', code: 'invalid_drawing', message, line }) : undefined) ?? [] : []
  const lampNames = rigLampNames(geo, drawsMeshes ? geometryLampNames(behaviorSource, params, drawn) : [])
  for (const j of decl.joints) {
    if (!jointNames.has(j)) missing('joint', j, `declared joint "${j}" is not a rig joint`)
  }
  for (const g of decl.grippers) {
    if (!linkNames.has(g)) diagnostics.push({ kind: 'rig', message: `declared gripper "${g}" is not a rig link` })
  }
  const servoNames = geo.kind === 'rig' ? new Set(geo.joints.filter((j) => j.servo).map((j) => j.name)) : new Set<string>()
  for (const sv of decl.servos) {
    if (!servoNames.has(sv)) missing('servo', sv, jointNames.has(sv) ? `declared servo "${sv}" is a rig joint without \`servo\`: give the joint a servo in the manifest, or ${oip ? 'move it with a positionDrive' : 'command it through ctx.joints'}` : `declared servo "${sv}" is not a rig joint`)
  }
  for (const j of decl.joints) {
    if (servoNames.has(j)) diagnostics.push({ kind: 'rig', message: oip ? `joint "${j}" is a servo: move it with a servoDrive component` : `joint "${j}" is a servo: drive it through ctx.servos.${j}, not ctx.joints (a servo poses its own joint, and a direct write is ignored)` })
  }
  for (const l of decl.lamps) {
    if (!lampNames.has(l)) missing('lamp', l, `declared lamp "${l}" is not a rig lamp (an entry of a link's \`lamps\`, named or taking the link's name, or of a drawn submesh's \`lamps\`)`)
  }

  if (decl.robot) {
    const r = decl.robot
    if (r.gripper !== undefined && !linkNames.has(r.gripper)) diagnostics.push({ kind: 'rig', message: `robot.gripper "${r.gripper}" is not a rig link` })
    if (r.tool !== undefined && !linkNames.has(r.tool)) diagnostics.push({ kind: 'rig', message: `robot.tool "${r.tool}" is not a rig link, so the tool is drawn on nothing` })
    if (r.lamp !== undefined && !lampNames.has(r.lamp)) diagnostics.push({ kind: 'rig', message: `robot.lamp "${r.lamp}" is not a rig lamp` })
    if (r.gripJoint !== undefined && !jointNames.has(r.gripJoint.name)) diagnostics.push({ kind: 'rig', message: `robot.gripJoint "${r.gripJoint.name}" is not a rig joint` })
    if (r.hand !== undefined) {
      if (!linkNames.has(r.hand.gripper)) diagnostics.push({ kind: 'rig', message: `robot.hand.gripper "${r.hand.gripper}" is not a rig link` })
      if (!jointNames.has(r.hand.gripJoint.name)) diagnostics.push({ kind: 'rig', message: `robot.hand.gripJoint "${r.hand.gripJoint.name}" is not a rig joint` })
      const tool = params.tool
      if (tool?.type !== 'enum' || !(tool.options ?? []).some((o) => o.value === 'hand'))
        diagnostics.push({ kind: 'package', message: "robot.hand: the robot grips with its own hand while its `tool` param is 'hand', but it has no enum `tool` param offering 'hand'" })
    }
    for (const [name, type] of Object.entries(ROBOT_PARAMS)) {
      const spec = params[name]
      if (spec && spec.type !== type) diagnostics.push({ kind: 'package', message: `robot: the controller reads param "${name}" as a ${type}, but it is declared as a ${spec.type}` })
    }
  }

  const pkg: PartPackage = {
    format: PACKAGE_FORMAT,
    id: manifest.id,
    name: manifest.name,
    params,
    behavior: behaviorSource,
    geometry: manifest.geometry,
  }
  if (oip?.geometry) pkg.scriptLinks = oip.geometry.links.map(link => link.name)
  if (manifest.category !== undefined) pkg.category = manifest.category
  if (manifest.description !== undefined) pkg.description = manifest.description
  if (manifest.attribution !== undefined) pkg.attribution = manifest.attribution
  // a file name still here was never joined (partAssets.ts), which validatePartPackage reports
  if (manifest.locales !== undefined) pkg.locales = manifest.locales as PartPackage['locales']
  if (decl.interactive) pkg.interactive = true
  if (decl.useParam !== undefined) {
    if (!decl.interactive) diagnostics.push({ kind: 'package', message: 'useParam: requires interactive: true' })
    else if (typeof decl.useParam !== 'string' || params[decl.useParam]?.type !== 'boolean')
      diagnostics.push({ kind: 'package', message: `useParam: must name a boolean param (got ${JSON.stringify(decl.useParam)})` })
    else if (!reports(decl.useParam))
      diagnostics.push({
        kind: 'package',
        message: `useParam: names "${decl.useParam}" as the hand state, so step() must also call ctx.report('${decl.useParam}', <the state the device is in>)`,
      })
    else pkg.useParam = decl.useParam
  }
  if (decl.useLinks !== undefined) {
    const links = decl.useLinks
    const before = diagnostics.length
    if (links === null || typeof links !== 'object' || Array.isArray(links))
      diagnostics.push({ kind: 'package', message: 'useLinks: must map link names to a boolean param or true' })
    else if (Object.keys(links).length === 0) {
      // nothing to bake
    } else if (!decl.interactive) diagnostics.push({ kind: 'package', message: 'useLinks: requires interactive: true' })
    else {
      for (const [link, state] of Object.entries(links)) {
        if (!linkNames.has(link)) diagnostics.push({ kind: 'rig', message: `useLinks: "${link}" is not a rig link, so no press reaches it` })
        if (state === true) continue
        if (typeof state !== 'string' || params[state]?.type !== 'boolean')
          diagnostics.push({ kind: 'package', message: `useLinks.${link}: must name a boolean param or be true (got ${JSON.stringify(state)})` })
        else if (!reports(state))
          diagnostics.push({ kind: 'package', message: `useLinks.${link}: names "${state}" as the hand state, so step() must also call ctx.report('${state}', <the state the device is in>)` })
      }
    }
    if (diagnostics.length === before && Object.keys(links).length > 0) pkg.useLinks = links
  }
  for (const [key, spec] of Object.entries(params)) {
    const target = spec?.type === 'tag' ? spec.setpointFor : undefined
    if (typeof target !== 'string' || !target) continue
    if (!reports(target)) {
      diagnostics.push({
        kind: 'package',
        message: `params.${key}.setpointFor: declares it replaces "${target}", so step() must also call ctx.report('${target}', <effective value>)`,
      })
    }
  }
  if (decl.unit) pkg.unit = decl.unit
  if (manifest.snap !== undefined) {
    pkg.snap = canonicalSnap(manifest.snap)
    if (decl.snap !== undefined && JSON.stringify(canonicalSnap(decl.snap)) !== JSON.stringify(pkg.snap)) {
      diagnostics.push({ kind: 'package', message: 'snap is declared in the manifest AND differently in definePart: it belongs in the manifest (package format 4); remove it from definePart' })
    }
  } else if (decl.snap) pkg.snap = canonicalSnap(decl.snap)
  if (manifest.assets !== undefined) pkg.assets = manifest.assets.map(pinShippedAsset)
  if (manifest.materials !== undefined) pkg.materials = manifest.materials
  if (manifest.thumbnail !== undefined) pkg.thumbnail = manifest.thumbnail
  if ((manifest as { exposes?: unknown }).exposes !== undefined) {
    diagnostics.push({ kind: 'package', message: "exposes: retired with PLC tag scoping; a part's PLC interface is its 'tag' params, wired by name. Remove it" })
  }
  if (manifest.conveyor !== undefined) pkg.conveyor = manifest.conveyor
  if (manifest.ports !== undefined) pkg.ports = manifest.ports
  if (manifest.commsParam !== undefined) pkg.commsParam = manifest.commsParam
  if (manifest.holds !== undefined) pkg.holds = manifest.holds
  if (manifest.assembly !== undefined) pkg.assembly = manifest.assembly
  if (manifest.cargo !== undefined) {
    pkg.cargo = manifest.cargo
    if (geo.kind === 'rig') {
      const resolved = resolvePartParams(params, {}) as Record<string, unknown>
      const bounds = cargoPiecesBounds(cargoPieces(geo, resolved as RigParams, resolved))
      if (!bounds) diagnostics.push({ kind: 'package', message: 'cargo: the rig has no colliding link, so the cargo would have no body (a box or cylinder link without `collision: none`)' })
      else if (cargoCentreOffset(bounds) > 0.002) {
        const c = bounds.min.map((v, k) => ((v + bounds.max[k]!) / 2).toFixed(3)).join(', ')
        diagnostics.push({ kind: 'package', message: `cargo: its links' bounds are centred at (${c}), not on the part's origin. Cargo is centre-origin, like a box: move the links so their bounds are centred on (0, 0, 0)` })
      }
    }
  }
  const origin = canonicalOrigin(manifest).origin
  if (origin !== undefined) pkg.origin = origin
  if (manifest.credit !== undefined) pkg.credit = manifest.credit
  for (const p of validatePartPackage(pkg)) {
    const link = oip?.geometry && /^geometry\.links\[(\d+)\]/.exec(p.field)
    const location = link && oip?.geometry?.locations[Number(link[1]) - firstGenerated]
    const message = `${p.field}: ${p.message}`
    diagnostics.push(location ? { kind: 'rig', code: 'invalid_rig', message, ...location } : { kind: 'package', message })
  }
  for (const p of validateSnapParamRefs(pkg)) {
    diagnostics.push({ kind: 'package', message: `${p.field}: ${p.message}` })
  }
  for (const p of [...checkParamSpecs(params), ...checkGeometryRefs(manifest.geometry, params)]) {
    diagnostics.push({ kind: 'package', message: `${p.field}: ${p.message}` })
  }
  for (const r of oip ? [] : undeclaredParamReads(behaviorSource, params)) {
    const declared = Object.keys(params)
    diagnostics.push({
      kind: 'package',
      message: `ctx.params.${r.name} is not a param of this part, so it reads undefined${r.near ? ` (did you mean "${r.near}"?)` : declared.length > 0 ? ` (its params: ${declared.join(', ')})` : ' (it declares none)'}`,
      line: r.line,
      column: r.column,
    })
  }
  for (const r of oip ? [] : tagKindMismatches(behaviorSource, params)) {
    const text = r.stType === 'STRING'
    diagnostics.push({
      kind: 'package',
      message: `ctx.${r.call}(ctx.params.${r.param}): the param declares stType '${r.stType}', which ${text ? 'carries text: use ctx.readText / ctx.writeText' : "carries no text: declare stType: 'STRING', or use the bit and number calls"}`,
      line: r.line,
      column: r.column,
    })
  }
  for (const r of oip ? [] : unknownSensingNames(behaviorSource, manifest.geometry)) {
    const hint = r.near ? ` (did you mean "${r.near}"?)` : r.known.length > 0 ? ` (its ${r.what}s: ${r.known.join(', ')})` : ` (no link declares a \`${r.what}\`)`
    diagnostics.push({
      kind: 'rig',
      message: `ctx.${r.call}('${r.name}'): no rig link "${r.name}" has a ${r.what}, so it always reads ${r.what === 'beam' ? 'clear' : 'empty'}${hint}`,
      line: r.line,
      column: r.column,
    })
  }
  const WHAT = { joints: 'joint', lamps: 'lamp', grips: 'link', servos: 'servo joint' } as const
  for (const r of oip ? [] : unknownCommandNames(behaviorSource, { lamps: [...lampNames], ...(geo.kind === 'rig' ? { joints: [...jointNames], grips: [...linkNames], servos: [...servoNames] } : {}) })) {
    const hint = r.near ? ` (did you mean "${r.near}"?)` : r.known.length > 0 && r.known.length <= 12 ? ` (it has: ${r.known.join(', ')})` : r.known.length === 0 ? ' (it has none)' : ''
    diagnostics.push({
      kind: 'rig',
      message: `ctx.${r.bag}.${r.name}: the part has no ${WHAT[r.bag]} "${r.name}", so ${r.bag === 'servos' ? 'it reads undefined' : 'the write does nothing'}${hint}`,
      line: r.line,
      column: r.column,
    })
  }
  const matIds = new Set((manifest.materials ?? []).map((m) => m.id))
  const parts = [...drawn, ...(oip?.meshes ?? [])]
  const where = oip ? 'draw: a mesh' : 'geometry(): a submesh'
  const block = oip ? 'draw' : 'geometry()'
  const undeclared = [...new Set(parts.flatMap((p) => (p.material ? [p.material] : [])))].filter((id) => !matIds.has(id))
  const toolMats = ROBOT_TOOL_MATERIALS.filter((m) => undeclared.includes(m.id))
  if (toolMats.length > 0) {
    diagnostics.push({ kind: 'package', message: `the robot's tool (the link \`robot.tool\` names) draws in ${toolMats.map((m) => `"${m.id}"`).join(', ')}, which the manifest's \`materials\` do not declare. Add: ${toolMats.map((m) => JSON.stringify(m)).join(', ')}` })
  }
  for (const id of undeclared) {
    if (toolMats.some((m) => m.id === id)) continue
    if (!matIds.has(id)) diagnostics.push({ kind: 'package', message: `${where} names material "${id}", which the manifest's \`materials\` do not declare (it would draw in the host's neutral grey)` })
  }
  const unnamed = pkg.conveyor?.speedParam === undefined && parts.some((p) => (p.spin && p.spin.speed === undefined) || (p.scroll && p.scroll.speed === undefined))
  if (unnamed) diagnostics.push({ kind: 'package', message: `${where}'s spin or scroll names no speed, and this part declares no conveyor speed param to turn with; name the param that drives it (spin: { ..., speed: "fanSpeed" })` })
  if (pkg.conveyor?.speedParam === undefined && manifest.geometry.kind === 'rig') {
    for (const l of manifest.geometry.links) {
      if (l.shape.kind !== 'mesh') continue
      for (const key of ['spinNodes', 'slideNodes'] as const) {
        if (l.shape[key]?.some((sp) => sp.speed === undefined)) {
          diagnostics.push({ kind: 'rig', message: `link "${l.name}": a ${key} entry names no speed, and this part declares no conveyor speed param to move with; name the param that drives it (${key}: [{ ..., speed: 'fanSpeed' }])` })
        }
      }
    }
  }
  const meshes: readonly (Omit<MeshPart, 'desc'> & { instanced?: boolean })[] = oip?.meshes ?? drawn
  const objectGrain = new Set((manifest.materials ?? []).filter((m) => m.triplanar?.space === 'object').map((m) => m.id))
  for (const p of meshes) {
    if (!p.spin || !(p.instances || p.instanced)) continue
    const [x, y, z] = p.spin.axis
    const len = Math.hypot(x, y, z)
    if (!(len > 0) || Math.abs(z / len) < 1 - 1e-6) {
      diagnostics.push({ kind: 'package', message: `${block}: a spinning instanced bank turns each instance about its own local Z, so its spin.axis must be [0, 0, 1] or [0, 0, -1] (got ${JSON.stringify(p.spin.axis)}); lay the template's axle along Z` })
    }
    if (p.material ? !objectGrain.has(p.material) : p.finish !== 'roller') {
      diagnostics.push({
        kind: 'package',
        message: `${block}: a spinning instanced bank turns its material's grain, not its geometry, and ${p.material ? `material "${p.material}" has no object-space triplanar grain` : `finish ${JSON.stringify(p.finish ?? 'mesh')} has no grain`} to turn, so it holds still. Give it finish 'roller' or a material with triplanar: { space: 'object' }, or draw each one as its own submesh, which turns its mesh (a toothed sprocket)`,
      })
    }
  }
  for (const p of meshes) {
    const f = (p as { friction?: unknown }).friction
    if (f === undefined) continue
    if (typeof f !== 'number' || !Number.isFinite(f) || f < 0 || f > 2) diagnostics.push({ kind: 'package', message: `${where}'s friction must be a number from 0 to 2, the scale a conveyor frictionParam uses (got ${JSON.stringify(f)})` })
    else if (p.collision === undefined) diagnostics.push({ kind: 'package', message: `${where} has a friction but no collision, so nothing collides with it; give it collision: "hull" or "box"` })
    else if (p.sideGuard !== undefined) diagnostics.push({ kind: 'package', message: `${block}: a side guard has no friction (cargo slides along it); drop friction or the sideGuard` })
    else if (manifest.geometry.kind === 'rig') diagnostics.push({ kind: 'package', message: `${block}: on a rig, a drawn mesh is render-only, so its friction does nothing; set friction on the link` })
  }
  for (const p of drawn) {
    const s = p.squash
    if (!s) continue
    if (!(typeof s.amount === 'number' && s.amount > 0 && s.amount <= 1)) diagnostics.push({ kind: 'package', message: `geometry(): squash.amount must be a number in (0, 1] (got ${JSON.stringify(s.amount)})` })
    if (!lampNames.has(s.lamp)) diagnostics.push({ kind: 'package', message: `geometry(): squash.lamp "${String(s.lamp)}" is not a lamp in this rig, so the squash never fires` })
    if (manifest.geometry.kind !== 'rig') diagnostics.push({ kind: 'package', message: 'geometry(): squash compresses a submesh along its rig link, and this part is not a rig' })
    if (p.spin) diagnostics.push({ kind: 'package', message: 'geometry(): a submesh cannot both spin and squash' })
  }
  if (!decl.hasStep) diagnostics.push({ kind: 'load', message: 'definePart({...}) has no step(ctx) - every part needs one, even an empty `step() {}` for passive cargo' })
  if (decl.hasBoth) diagnostics.push({ kind: 'load', message: 'definePart({...}) has both step(ctx) and react(ctx) - a part runs every tick (step) or when its inputs change (react), not both' })

  const ok = diagnostics.length === 0
  if (manifest.sdk !== undefined) pkg.sdk = manifest.sdk
  return ok ? { ok, diagnostics, package: stampSdk(pkg) } : { ok, diagnostics }
}

/** One-line summary of diagnostics for a thrown error / log line; '' when clean. */
export function formatPartDiagnostics(diagnostics: PartDiagnostic[]): string {
  return diagnostics
    .map((d) => {
      const at = d.line !== undefined ? ` (line ${d.line}:${d.column ?? 1})` : ''
      return `[${d.kind}] ${d.message}${at}`
    })
    .join('; ')
}
