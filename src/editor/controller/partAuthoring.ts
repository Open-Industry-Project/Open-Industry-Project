// Part authoring of the EditorController (../controller.ts): rig node / joint edits, the
// behavior script, importing and creating parts. No state of its own: every edit is a package commit through
// the store, so each function takes only the narrow slice of the controller it uses (AuthoringDeps).

import { getPackage, hasPackage, listPackages, registerPackage, registryRevision } from '../../core/parts/partRegistry'
import { packageCategory, sameCategory } from '../../core/parts/partCategory'
import { behaviorMentions, renameRigJoint as renamedJoints, renameRigLink, renameRigNameRefs } from '../../core/parts/partPackage'
import { validatePartPackage } from '../../core/parts/partValidate'
import { asNewPartFrom } from '../../core/builtInVersion'
import { partIdSuffix } from '../../core/scene/scene'
import { base64ToBytes, bytesToBase64 } from '../../core/parts/partAssets'
import { fitRigToModel } from '../../core/parts/modelFit'
import { meshLinkBox, parseGlb, type Box3Like } from '../../core/glbBox'
import { canDeleteRigNode, canRenameRigNode, defaultShape, hasScriptChild, rigSubtree } from '../rigTree'
import { mergeRigPiece as mergedGeometry, releaseKeptNodes, reparentRigLink as reparentedGeometry, setRigPivot as pivotedGeometry, splitRigNode as splitGeometry } from '../rigSplit'
import { leaveOutPieces as withoutPieces, putBackPieces as withPieces } from '../rigLeaveOut'
import { DEFAULT_MAGAZINE_CAPACITY, gripConfigKey, hasGripTag, isHandEditedPanelScript, isReplaceableBehavior, jointPlcKeys, nextPanelScript, magazineConfigKey, magazineTagOf, readJointPlcConfig, type JointPlcConfig, type JointPlcMode } from '../jointPlcControl'
import type { AuthorableShapeKind } from '../rigTree'
import type { ConveyorDecl, PartAsset, PartMaterial, PartPackage, PartPort, RigGeometry, RigGrip, RigJoint, RigLink, RigMagazine, RigServo, RigShape } from '../../core/parts/partPackage'
import { buildPackage, manifestOfPackage } from '../../sim/buildPackage'
import type { PackageManifest } from '../../sim/buildPackage'
import { parsePartBytes, parsePartText } from '../parts/partFile'
import { largeModelAdvisory } from '../parts/modelStorage'
import { rigPoseColumns, robotDeclOfScript, type RobotColumn } from '../../core/robot/robotIk'
import { legacyJsCompatReady, prepareLegacyJsCompat } from '../../sim/legacyJsCompat'
import { validatePart } from '../../sim/validatePart'
import type { PartDiagnostic } from '../../sim/validatePart'
import type { SdkPart } from '../../core/types'
import type { EditorController } from '../controller'
import type { EditorState } from '../store/store'
import { arrayInstanceDeltas, linkCollisionBox, resolvedGrabReach, resolvedGrabZone, resolvedGripTakes, shapeHalfExtents, type RigParams } from '../../core/rig/rigPose'
import { resolvePartParams } from '../../core/parts/partScript'
import { defineMessages, t } from '../../core/i18n'
import { EMPTY_OIP_PART, isOipScript } from '../../core/parts/oipSource'
import { prepareScriptCompiler, scriptCompilerReady } from '../../core/parts/oipBackend'
import { madeStock, productSize } from '../../core/heldStock'
import { withoutLocalizedNames } from '../../core/parts/partLocales'

const M = defineMessages('partAuthoring', {
  notRenamed: 'Node not renamed',
  notDeleted: 'Node not deleted',
  jointStays: 'Joint not removed',
  declined: 'The script of this part uses “{name}”. Rename it again and let the script be changed too.',
  inUse: 'The script of this part does not work without “{name}”. {reason}',
  noControl: 'PLC control not changed',
  noCompiler: 'The script compiler did not load. Check the connection and try again.',
})

/** what part authoring reads and drives: the store (packages, selection, undo), the view (the rig gizmo's held pose),
 *  the read-only gate, and opening a definition as its own scene */
export type AuthoringDeps = Pick<EditorController, 'store' | 'view' | 'readOnly' | 'editPartPackage'>

export function editRigLink(
  ec: AuthoringDeps,
  packageId: string,
  linkName: string,
  patch: { offset?: [number, number, number]; rotation?: [number, number, number]; shape?: RigShape; grip?: RigGrip | null; magazine?: RigMagazine; step?: [number, number, number]; copies?: number },
): void {
  const pkg = getPackage(packageId)
  if (!pkg || pkg.geometry.kind !== 'rig' || pkg.scriptLinks?.includes(linkName)) return
  if ((patch.grip === null || patch.magazine) && afterCompiler(ec, pkg, t(M.noControl), () => editRigLink(ec, packageId, linkName, patch))) return
  const links = pkg.geometry.links.map((l): RigLink => {
    if (l.name !== linkName) return l
    const next: RigLink = { ...l }
    if (patch.offset) next.offset = patch.offset
    // editing the Euler rotation supersedes any authored quaternion (restQuatOf prefers quat otherwise)
    if (patch.rotation) {
      next.rotation = patch.rotation
      delete next.quat
    }
    if (patch.shape) next.shape = patch.shape
    // the node's grip area (RigLink.grip); null takes it away
    if (patch.grip === null) delete next.grip
    else if (patch.grip) next.grip = patch.grip
    // a magazine node's settings (RigLink.magazine), and the pitch of its positions (its array's step)
    if (patch.magazine) next.magazine = patch.magazine
    if (patch.step && next.array) next.array = { ...next.array, step: patch.step }
    if (patch.copies !== undefined && next.array && next.array.count === undefined) next.array = { ...next.array, copies: patch.copies }
    return next
  })
  const edited = { ...pkg, geometry: { ...pkg.geometry, links } }
  // a grip area taken away goes out of a panel-written script with it, and a magazine's stored product is that
  // script's default
  const next = patch.grip === null || patch.magazine ? withJointPlcScript(edited) : edited
  const reason = patch.grip === null ? brokenBy(pkg, next) : undefined
  if (reason !== undefined) {
    ec.store.showSaveNotice(t(M.noControl), t(M.inUse, { name: linkName, reason }))
    return
  }
  ec.store.commitPackage('Edit node', next, { coalesceKey: `rig:${packageId}:${linkName}` })
}

export function setRigLinkHidden(ec: AuthoringDeps, packageId: string, linkName: string, hidden: boolean): void {
  const pkg = getPackage(packageId)
  if (!pkg || pkg.geometry.kind !== 'rig' || pkg.scriptLinks?.includes(linkName)) return
  const links = pkg.geometry.links.map((l): RigLink => {
    if (l.name !== linkName) return l
    if (hidden) return { ...l, hidden: true }
    const rest = { ...l } // unhiding drops the flag entirely (visible is the default)
    delete rest.hidden
    return rest
  })
  ec.store.commitPackage(hidden ? 'Hide node' : 'Show node', { ...pkg, geometry: { ...pkg.geometry, links } })
}

/** Make an edit that checks the script of an OIP Script part, or has the panel write its script again, once the
 *  compiler is loaded. False when it is loaded. */
function afterCompiler(ec: AuthoringDeps, pkg: PartPackage, title: string, edit: () => void): boolean {
  if (scriptCompilerReady() || (!isOipScript(pkg.behavior) && !readJointPlcConfig(pkg.behavior))) return false
  void prepareScriptCompiler().then(edit, () => ec.store.showSaveNotice(title, t(M.noCompiler)))
  return true
}

/**
 * What is wrong with an OIP Script part after an edit of its nodes. Such an edit is not made, because the app does not
 * open a project with a part that fails its checks.
 */
function brokenBy(pkg: PartPackage, edited: PartPackage): string | undefined {
  if (!isOipScript(edited.behavior)) return undefined
  const { ok, diagnostics } = validatePart(manifestOfPackage(edited), edited.behavior)
  if (ok || !validatePart(manifestOfPackage(pkg), pkg.behavior).ok) return undefined
  return diagnostics[0]?.message ?? ''
}

export function renameRigNode(
  ec: AuthoringDeps,
  packageId: string,
  linkName: string,
  rawName: string,
  confirmBehaviorRewrite?: (count: number) => boolean,
): boolean {
  const pkg = getPackage(packageId)
  if (!pkg || pkg.geometry.kind !== 'rig' || !canRenameRigNode(pkg, linkName)) return false
  const next = renameRigLink(pkg.geometry, linkName, rawName)
  if (!next) return false // blank/unchanged/colliding name - nothing to commit (and no prompt)
  if (afterCompiler(ec, pkg, t(M.notRenamed), () => renameRigNode(ec, packageId, linkName, rawName, confirmBehaviorRewrite))) return true
  const newName = rawName.trim()
  const geometry = { ...pkg.geometry, links: next.links, joints: next.joints }
  // a panel-written script that drives this node's grip area or magazine is written again under the new name, with
  // nothing asked
  const config = readJointPlcConfig(pkg.behavior)
  if (config && !isHandEditedPanelScript(pkg.behavior) && (hasGripTag(config, linkName) || magazineTagOf(config, linkName))) {
    const to: Record<string, string> = { [gripConfigKey(linkName)]: gripConfigKey(newName), [magazineConfigKey(linkName)]: magazineConfigKey(newName) }
    const renamed = Object.fromEntries(Object.entries(config).map(([k, v]) => [to[k] ?? k, v]))
    ec.store.commitPackage('Rename node', withJointPlcScript({ ...pkg, geometry }, renamed))
  } else {
    // guarded behavior-source half: rewrite whole-literal link-name args only when the author opts in
    const rewrite = renameRigNameRefs(pkg.behavior, linkName, newName)
    const behavior = rewrite.count > 0 && confirmBehaviorRewrite?.(rewrite.count) ? rewrite.source : pkg.behavior
    const edited = { ...pkg, behavior, geometry }
    const reason = brokenBy(pkg, edited)
    if (reason !== undefined) {
      const declined = rewrite.count > 0 && behavior === pkg.behavior
      ec.store.showSaveNotice(t(M.notRenamed), declined ? t(M.declined, { name: linkName }) : t(M.inUse, { name: linkName, reason }))
      return false
    }
    ec.store.commitPackage('Rename node', edited)
  }
  // keep the renamed node selected under its new identity (so the Inspector + highlight don't drop it)
  const st = ec.store.getState()
  const sel = st.selectedRigNode
  if (sel && sel.linkName === linkName) {
    const p = st.scene.parts.find((x) => x.id === sel.partId)
    if (p?.type === 'part' && (p as SdkPart).packageId === packageId) ec.store.selectRigNode(sel.partId, newName)
  }
  return true
}

export function renameRigJoint(ec: AuthoringDeps, packageId: string, jointName: string, rawName: string): boolean {
  const pkg = getPackage(packageId)
  if (!pkg || pkg.geometry.kind !== 'rig') return false
  if (behaviorMentions(pkg.behavior, jointName)) return false
  const joints = renamedJoints(pkg.geometry.joints, jointName, rawName)
  if (!joints) return false
  ec.store.commitPackage('Rename joint', { ...pkg, geometry: { ...pkg.geometry, joints } })
  return true
}

/**
 * Make `linkName` a mesh of the GLB `glb`, embedded in the part, as one undo step. When the part is just that model
 * (core/parts/modelFit.ts) it is fitted to it in the same step: standing on the origin, with a collider and bounds
 * of the model's size. `warning` is the advisory for a large embed. Bytes that are not a GLB change nothing and come
 * back `unreadable`: embedded, they would draw nothing and give no reason.
 */
export function setLinkMesh(
  ec: Pick<AuthoringDeps, 'store'>,
  packageId: string,
  linkName: string,
  glb: Uint8Array,
  label = 'Import model',
): { warning: string | null; fitted: boolean; unreadable?: true } {
  const pkg = getPackage(packageId)
  if (!pkg || pkg.geometry.kind !== 'rig' || pkg.scriptLinks?.includes(linkName)) return { warning: null, fitted: false }
  let json: ReturnType<typeof parseGlb>['json']
  try {
    json = parseGlb(glb).json
  } catch {
    return { warning: null, fitted: false, unreadable: true }
  }
  const dataBase64 = bytesToBase64(glb)
  const assets = [...(pkg.assets ?? [])]
  let n = assets.length + 1
  let assetId = `mesh-${n}`
  while (assets.some((a) => a.id === assetId)) assetId = `mesh-${++n}`
  assets.push({ id: assetId, mime: 'model/gltf-binary', data: dataBase64 })
  const shape = { kind: 'mesh' as const, asset: assetId }
  const geometry = { ...pkg.geometry, links: pkg.geometry.links.map((l): RigLink => (l.name === linkName ? { ...l, shape } : l)) }
  let box: Box3Like | null = null
  try {
    // the whole model, as the new shape draws it (no node, carving or scale yet)
    box = meshLinkBox(json, {})
  } catch {
    // a GLB with nothing to measure: it is embedded, and there is nothing to fit to
  }
  const fitted = box ? fitRigToModel(geometry, linkName, box) : null
  ec.store.commitPackage(label, { ...pkg, geometry: fitted ?? geometry, assets })
  // advisory only: a refused save is detected and reported by projectFile.saveStoredProject, which sees the quota
  return { warning: largeModelAdvisory(glb.length), fitted: !!fitted }
}

/** setLinkMesh from the Inspector's import: a part fitted to its model took the model's size, so the open Part Editor
 *  frames it again, as opening it did */
export function importLinkMesh(ec: Pick<AuthoringDeps, 'store' | 'view'>, packageId: string, linkName: string, glb: Uint8Array): ReturnType<typeof setLinkMesh> {
  const res = setLinkMesh(ec, packageId, linkName, glb)
  const focus = ec.store.getState().focusedPartId
  if (res.fitted && focus) ec.view.focusOn([focus])
  return res
}

export function addRigNode(ec: AuthoringDeps, packageId: string, parentLinkName: string, kind: AuthorableShapeKind = 'box'): void {
  const pkg = getPackage(packageId)
  if (!pkg || pkg.geometry.kind !== 'rig') return
  const links = pkg.geometry.links
  let n = links.length + 1
  let name = `node-${n}`
  while (links.some((l) => l.name === name)) name = `node-${++n}`
  const node: RigLink = { name, parent: parentLinkName, shape: defaultShape(kind), offset: [0, 0.3, 0] }
  ec.store.commitPackage('Add node', { ...pkg, geometry: { ...pkg.geometry, links: [...links, node] } })
  const focused = ec.store.getState().focusedPartId
  if (focused) ec.store.selectRigNode(focused, name)
}

/** The grip area of the selected rig node, as the view draws it (RenderView.setGripArea): the volume the sim takes
 *  cargo from (sim/rigDriver.ts), so a box by its resolved zone, else the sphere past the node's own half extent. */
export function selectedGripArea(s: Pick<EditorState, 'selectedRigNode' | 'scene' | 'selectedIds' | 'running'>): Parameters<EditorController['view']['setGripArea']>[0] {
  // a node, or one selected part whose magazine makes its own stock: the stock it starts a run with is shown on it
  const only = s.selectedRigNode ? undefined : s.selectedIds.length === 1 ? s.scene.parts.find((p) => p.id === s.selectedIds[0]) : undefined
  const made = only ? madeStock(only) : null
  const sel = s.selectedRigNode ?? (only && made ? { partId: only.id, linkName: made.link } : null)
  if (!sel) return null
  const part = s.scene.parts.find((p) => p.id === sel.partId)
  if (part?.type !== 'part') return null
  const geometry = getPackage((part as SdkPart).packageId)?.geometry
  const link = geometry?.kind === 'rig' ? geometry.links.find((l) => l.name === sel.linkName) : undefined
  if (!link?.grip) return null
  const params = (part as SdkPart).params as RigParams
  // the part the gripper is made for, where it holds it; a part that is not loaded is not shown
  const takes = resolvedGripTakes(link)
  const held = takes && hasPackage(takes.part) ? { held: { packageId: takes.part, at: takes.at, quat: takes.quat } } : {}
  const zone = resolvedGrabZone(link, params)
  // a magazine node: the whole stack is drawn, from its first position to its last, with one item of the stored
  // product in the first. A position's grip area is 0.6 of an item, so the box is that much larger
  if (zone && link.magazine && link.array) {
    const resolved = resolvePartParams(getPackage((part as SdkPart).packageId)?.params ?? {}, params) as RigParams
    const deltas = arrayInstanceDeltas(link.array, resolved, undefined, link.showParam)
    const last = deltas[deltas.length - 1] ?? [0, 0, 0]
    const item: [number, number, number] = [zone.half[0] / 0.6, zone.half[1] / 0.6, zone.half[2] / 0.6]
    // A node: the product the node's Magazine section names, in every position. A placed copy: the product it is
    // set to, in the positions it starts a run with. Not during a run, where the real items are there to see
    // the copy's product as the run resolves it: the param's default when the copy sets none
    const picked = made && link.magazine.partParam ? resolved[link.magazine.partParam] : undefined
    const product = typeof picked === 'string' && picked ? picked : link.magazine.part
    const shown = s.running ? 0 : made ? made.amount : deltas.length
    return {
      ...sel,
      box: {
        half: [item[0] + Math.abs(last[0]) / 2, item[1] + Math.abs(last[1]) / 2, item[2] + Math.abs(last[2]) / 2],
        offset: [zone.offset[0] + last[0] / 2, zone.offset[1] + last[1] / 2, zone.offset[2] + last[2] / 2],
      },
      ...(shown > 0 && hasPackage(product) ? { held: { packageId: product, at: zone.offset, quat: [0, 0, 0, 1] as const, copies: deltas.slice(1, shown) } } : {}),
    }
  }
  if (zone) return { ...sel, box: zone, ...held }
  const he = shapeHalfExtents(link.shape, linkCollisionBox(link))
  return { ...sel, radius: Math.max(he[0], he[1], he[2]) + resolvedGrabReach(link, params), ...held }
}

/** selectedGripArea, worked out again only when the selection, the scene's parts or a package has changed: the
 *  controller asks on every store change, most of which are none of those */
export function gripAreaSelector(): (s: Pick<EditorState, 'selectedRigNode' | 'scene' | 'selectedIds' | 'running'>) => ReturnType<typeof selectedGripArea> {
  let sel: EditorState['selectedRigNode'] | undefined
  let ids: unknown
  let running: boolean | undefined
  let parts: unknown
  let rev = -1
  let last: ReturnType<typeof selectedGripArea> = null
  return (s) => {
    if (!s.selectedRigNode && s.selectedIds.length !== 1) return null
    if (s.selectedRigNode === sel && s.selectedIds === ids && s.running === running && s.scene.parts === parts && registryRevision() === rev) return last
    sel = s.selectedRigNode
    ids = s.selectedIds
    running = s.running
    parts = s.scene.parts
    rev = registryRevision()
    return (last = selectedGripArea(s))
  }
}

/** the side of a new grip area's box (m): a small part's worth, sized afterwards in the Inspector */
const NEW_GRIP_SIZE = 0.1

/**
 * Add a grip area under `parentLinkName`: a child frame node with a box pickup volume (RigLink.grip) centred on the
 * parent's origin, selected so it can be moved and sized next. A node of its own, so the area is placed with the
 * node's Offset and the move gizmo like anything else in the part.
 */
export function addGripArea(ec: AuthoringDeps, packageId: string, parentLinkName: string): void {
  const pkg = getPackage(packageId)
  if (!pkg || pkg.geometry.kind !== 'rig') return
  const links = pkg.geometry.links
  let name = 'grip'
  for (let n = 2; links.some((l) => l.name === name); n++) name = `grip-${n}`
  const node: RigLink = { name, parent: parentLinkName, shape: defaultShape('frame'), offset: [0, 0, 0], grip: { zone: { size: [NEW_GRIP_SIZE, NEW_GRIP_SIZE, NEW_GRIP_SIZE] } } }
  ec.store.commitPackage('Add grip area', { ...pkg, geometry: { ...pkg.geometry, links: [...links, node] } })
  const focused = ec.store.getState().focusedPartId
  if (focused) ec.store.selectRigNode(focused, name)
}

/** Split a GLB node out of a whole-scene mesh link into a new node under `parentLinkName` (rigSplit.splitRigNode),
 *  and select the new node so its joint can be added next. False when the split would not line up. */
export function splitRigMeshNode(ec: AuthoringDeps, packageId: string, sourceLinkName: string, glbNode: string, parentLinkName: string): boolean {
  const pkg = getPackage(packageId)
  if (!pkg || pkg.geometry.kind !== 'rig') return false
  const out = splitGeometry(pkg.geometry, sourceLinkName, glbNode, parentLinkName)
  if (!out) return false
  ec.store.commitPackage('Split out node', { ...pkg, geometry: out.geometry })
  const focused = ec.store.getState().focusedPartId
  if (focused) ec.store.selectRigNode(focused, out.name)
  return true
}

/** Leave the named pieces of the model `asset` out of the part, or draw them again (rigLeaveOut.ts), as one undo step.
 *  False when nothing of the model would be left, or a script owns a link that would change. */
export function setPiecesLeftOut(ec: AuthoringDeps, packageId: string, asset: string, names: readonly string[], out: boolean): boolean {
  const pkg = getPackage(packageId)
  if (!pkg || pkg.geometry.kind !== 'rig' || names.length === 0) return false
  const data = pkg.assets?.find((a) => a.id === asset)?.data
  const bytes = data ? base64ToBytes(data) : null
  if (!bytes) return false
  const { json } = parseGlb(bytes)
  const before = pkg.geometry
  const geometry = out ? withoutPieces(json, before, asset, names) : withPieces(json, before, asset, names)
  if (!geometry) return false
  if (pkg.scriptLinks?.some((name) => geometry.links.find((l) => l.name === name) !== before.links.find((l) => l.name === name))) return false
  ec.store.commitPackage(out ? 'Leave out pieces' : 'Put pieces back', { ...pkg, geometry })
  return true
}

/** Move the pivot of a link's joint to a point in part coordinates, keeping the rest pose (rigSplit.setRigPivot).
 *  When a frame had to be inserted to carry the joint, it is selected, since the joint now lives there. */
export function setRigJointPivot(ec: AuthoringDeps, packageId: string, linkName: string, pivot: [number, number, number]): boolean {
  const pkg = getPackage(packageId)
  if (!pkg || pkg.geometry.kind !== 'rig' || pkg.scriptLinks?.includes(linkName)) return false
  if (hasScriptChild(pkg, linkName) && pkg.geometry.links.find(l => l.name === linkName)?.shape.kind === 'frame') return false
  const out = pivotedGeometry(pkg.geometry, linkName, pivot)
  if (!out) return false
  if (out.geometry === pkg.geometry) return true
  ec.store.commitPackage('Move pivot', { ...pkg, geometry: out.geometry }, { coalesceKey: `pivot:${packageId}:${out.jointLink}` })
  const focused = ec.store.getState().focusedPartId
  if (focused && out.jointLink !== linkName) ec.store.selectRigNode(focused, out.jointLink)
  return true
}

/** Put a split piece back into the model node it came from (rigSplit.mergeRigPiece), selecting that node. */
export function mergeRigPiece(ec: AuthoringDeps, packageId: string, linkName: string): boolean {
  const pkg = getPackage(packageId)
  if (!pkg || pkg.geometry.kind !== 'rig' || hasScriptChild(pkg, linkName)) return false
  const out = mergedGeometry(pkg.geometry, linkName)
  if (!out) return false
  if (pkg.scriptLinks?.some(name => !out.geometry.links.some(l => l.name === name))) return false
  if (afterCompiler(ec, pkg, t(M.noControl), () => mergeRigPiece(ec, packageId, linkName))) return true
  ec.store.commitPackage('Merge node back', withJointPlcScript({ ...pkg, geometry: out.geometry }))
  const focused = ec.store.getState().focusedPartId
  if (focused) ec.store.selectRigNode(focused, out.select)
  return true
}

/** Move a node under another (undefined = the part root) without it moving at rest (rigSplit.reparentRigLink). */
export function reparentRigLink(ec: AuthoringDeps, packageId: string, linkName: string, parent: string | undefined): boolean {
  const pkg = getPackage(packageId)
  if (!pkg || pkg.geometry.kind !== 'rig' || pkg.scriptLinks?.includes(linkName)) return false
  const geometry = reparentedGeometry(pkg.geometry, linkName, parent)
  if (!geometry) return false
  ec.store.commitPackage('Change parent', { ...pkg, geometry })
  return true
}

/** The columns a posed row lists, in order (core rigPoseColumns, which the stopped scene's idle pose reads too). */
function poseColumns(pkg: PartPackage | undefined): RobotColumn[] {
  if (pkg?.geometry.kind !== 'rig') return []
  return rigPoseColumns(pkg.geometry, robotDeclOfScript(pkg.behavior))
}

export function captureRigPose(ec: AuthoringDeps, partId: string): number[] | null {
  const part = ec.store.getState().scene.parts.find((p) => p.id === partId)
  if (!part || part.type !== 'part') return null
  const columns = poseColumns(getPackage((part as SdkPart).packageId))
  if (columns.length === 0) return null
  const pose = ec.view.rigJointPose(partId) ?? {}
  const round = (v: number): number => Math.round(v * 100) / 100
  return columns.map(({ joint, unit }) => round((pose[joint.name] ?? 0) * unit))
}

export function previewRigPose(ec: AuthoringDeps, partId: string, row: readonly number[]): void {
  const part = ec.store.getState().scene.parts.find((p) => p.id === partId)
  if (!part || part.type !== 'part') return
  const pose: Record<string, number> = {}
  poseColumns(getPackage((part as SdkPart).packageId)).forEach(({ joint, unit }, i) => {
    const v = row[i]
    if (typeof v === 'number') pose[joint.name] = v / unit
  })
  ec.view.setRigJointPose(partId, pose)
}

export function deleteRigNode(ec: AuthoringDeps, packageId: string, linkName: string): void {
  const pkg = getPackage(packageId)
  if (!pkg || pkg.geometry.kind !== 'rig') return
  const { links, joints } = pkg.geometry
  if (!canDeleteRigNode(pkg.geometry, linkName, pkg.scriptLinks)) return
  if (afterCompiler(ec, pkg, t(M.notDeleted), () => deleteRigNode(ec, packageId, linkName))) return
  const remove = rigSubtree(pkg.geometry, linkName)
  // a removed piece of an imported model is drawn by the model again (rigSplit.releaseKeptNodes)
  const remaining = releaseKeptNodes(
    links.filter((l) => !remove.has(l.name)),
    links.filter((l) => remove.has(l.name)),
  )
  const edited = withJointPlcScript({ ...pkg, geometry: { ...pkg.geometry, links: remaining, joints: joints.filter((j) => !remove.has(j.link)) } })
  const reason = brokenBy(pkg, edited)
  if (reason !== undefined) {
    ec.store.showSaveNotice(t(M.notDeleted), t(M.inUse, { name: linkName, reason }))
    return
  }
  ec.store.commitPackage('Delete node', edited)
  const parent = links.find((l) => l.name === linkName)?.parent
  const next = parent && remaining.some((l) => l.name === parent) ? parent : remaining[0]!.name
  const focused = ec.store.getState().focusedPartId
  if (focused) ec.store.selectRigNode(focused, next)
}

export function setRigJoint(
  ec: AuthoringDeps,
  packageId: string,
  linkName: string,
  joint: { type: 'revolute' | 'prismatic'; axis: [number, number, number]; min: number; max: number; servo?: RigServo | null } | null,
): void {
  const pkg = getPackage(packageId)
  if (!pkg || pkg.geometry.kind !== 'rig') return
  if ((!joint || readJointPlcConfig(pkg.behavior)) && afterCompiler(ec, pkg, t(joint ? M.noControl : M.jointStays), () => setRigJoint(ec, packageId, linkName, joint))) return
  const all = pkg.geometry.joints
  const existing = all.find((j) => j.link === linkName)
  let joints: RigJoint[] = all.filter((j) => j.link !== linkName)
  if (joint) {
    const name = existing?.name ?? `${linkName}-joint`
    // the fields the panel does not edit (servo, rest, cosmetic, param limits) survive an edit of the ones it does
    let next: RigJoint = { ...existing, name, link: linkName, type: joint.type, axis: joint.axis, min: joint.min, max: joint.max }
    if (existing && existing.type !== joint.type) {
      // servo caps, rest and param limits are in the joint's unit (radians or metres), so a new type clears them
      const { servo: _servo, rest: _rest, minParam: _minParam, maxParam: _maxParam, ...kept } = next
      next = kept
    } else if (next.servo?.modulo !== undefined && (next.min > 0 || next.max < next.servo.modulo)) {
      // a wrapping servo's limits must cover 0 to modulo, so narrower limits stop the wrap
      const { modulo: _modulo, ...servo } = next.servo
      next.servo = servo
    }
    // a servo the panel sets or clears itself (Spins endlessly) comes after those rules
    if (joint.servo === null) delete next.servo
    else if (joint.servo) next.servo = joint.servo
    // in place: the idle pose rows and the servo list follow the joints' order
    joints = existing ? all.map((j) => (j === existing ? next : j)) : [...joints, next]
  }
  const edited = withJointPlcScript({ ...pkg, geometry: { ...pkg.geometry, joints } })
  const reason = joint ? undefined : brokenBy(pkg, edited)
  if (reason !== undefined) {
    ec.store.showSaveNotice(t(M.jointStays), t(M.inUse, { name: existing?.name ?? linkName, reason }))
    return
  }
  ec.store.commitPackage(joint ? 'Edit joint' : 'Remove joint', edited)
}

/** `pkg` with a panel-written PLC control script written again for its joints and grip areas (a joint's limits, or
 *  the removal of either). Every edit that changes or removes them commits through this: a script still naming a
 *  removed joint does not build. Any other script, or a rewrite that does not build, leaves `pkg` as it is.
 *  `config`: what to write it for, when that is not what the script says now (a renamed node). */
function withJointPlcScript(pkg: PartPackage, config: JointPlcConfig | null = readJointPlcConfig(pkg.behavior)): PartPackage {
  // a script the panel wrote and the author then edited is theirs: it is left as any script of their own is
  if (!config || pkg.geometry.kind !== 'rig' || isHandEditedPanelScript(pkg.behavior)) return pkg
  return panelPackage(pkg, config) ?? pkg
}

/**
 * `pkg` with the panel's script for `config`, or null when it does not build. The script the panel first replaced
 * comes back when `config` is empty (nextPanelScript). If that script no longer builds on the part as it is now,
 * the new-part template is written instead.
 */
function panelPackage(pkg: PartPackage, config: JointPlcConfig): PartPackage | null {
  // Replacing the script would also remove the geometry it builds.
  if (pkg.geometry.kind !== 'rig' || pkg.scriptLinks?.length) return null
  const { joints, links } = pkg.geometry
  for (const keep of [true, false]) {
    const result = validatePart(manifestOfPackage(pkg), nextPanelScript(pkg.behavior, pkg.name, config, joints, links, keep))
    if (result.ok && result.package) return result.package
  }
  return null
}

/** The confirm to replace a script holds only for the script it was given for, which can change while the compiler loads. */
const sameScript = (pkg: PartPackage) => () => getPackage(pkg.id)?.behavior === pkg.behavior

/** Make a change of the panel's controls once the compiler is loaded, which checks the script it writes. False when it is. */
function afterPanelCompiler(ec: AuthoringDeps, edit: () => void): boolean {
  if (scriptCompilerReady()) return false
  void prepareScriptCompiler().then(edit, () => ec.store.showSaveNotice(t(M.noControl), t(M.noCompiler)))
  return true
}

function canWritePlcBehavior(pkg: PartPackage, confirmReplace?: () => boolean): boolean {
  return !pkg.scriptLinks?.length && (isReplaceableBehavior(pkg.behavior) || confirmReplace?.() === true)
}

/**
 * Set the panel's PLC control for one node's grip area: Grip tag (`on`) or none, by writing the behavior script. A
 * script the panel did not write is replaced only after `confirmReplace`.
 */
export function setGripPlcControl(ec: AuthoringDeps, packageId: string, linkName: string, on: boolean, confirmReplace?: () => boolean): boolean {
  const pkg = getPackage(packageId)
  if (!pkg || pkg.geometry.kind !== 'rig') return false
  if (!canWritePlcBehavior(pkg, confirmReplace)) return false
  if (afterPanelCompiler(ec, () => setGripPlcControl(ec, packageId, linkName, on, sameScript(pkg)))) return true
  const config = { ...readJointPlcConfig(pkg.behavior) }
  const at = gripConfigKey(linkName)
  // a grip area already driven keeps its key stem, so its placed copies' tag names stay bound
  if (!on) delete config[at]
  else if (config[at]?.mode !== 'grip') config[at] = { mode: 'grip' }
  const next = panelPackage(pkg, config)
  if (!next) return false
  ec.store.commitPackage('PLC control', next, { coalesceKey: `plc:${packageId}:${at}` })
  return true
}

/** the size of a new magazine's item (m) when its product's size is not known */
const NEW_ITEM = 0.1

/**
 * `pkg` with the panel's control of one magazine node turned on (with `capacity` as the default of the capacity
 * param) or off, and its behavior written to match. On, the node's capacity and stored product are params of the
 * part, which the written script declares, so each placed copy sets them. Off, the script no longer declares them:
 * the node has a fixed number of positions and stores its fixed product. Null when the result is not a valid part.
 */
function withMagazinePlc(pkg: PartPackage, linkName: string, capacity: number | null): PartPackage | null {
  if (pkg.geometry.kind !== 'rig') return null
  const config = { ...readJointPlcConfig(pkg.behavior) }
  const at = magazineConfigKey(linkName)
  const prev = config[at]
  if (capacity === null) delete config[at]
  // a magazine already driven keeps its key stem, so its placed copies' values stay bound
  else config[at] = { mode: 'magazine', capacity, ...(prev?.key ? { key: prev.key } : {}) }
  const stem = capacity === null ? null : jointPlcKeys(config)[at]
  const links = pkg.geometry.links.map((l) => {
    if (l.name !== linkName || !l.magazine || !l.array) return l
    const magazine = { ...l.magazine }
    if (stem) magazine.partParam = stem.product
    else delete magazine.partParam
    // driven: the capacity is a param each placed copy sets. Not driven: a fixed number, set on the node
    const array = { ...l.array }
    if (stem) {
      array.count = stem.capacity
      delete array.copies
    } else {
      delete array.count
      array.copies = prev?.mode === 'magazine' ? prev.capacity : (l.array.copies ?? DEFAULT_MAGAZINE_CAPACITY)
    }
    return { ...l, array, magazine }
  })
  return panelPackage({ ...pkg, geometry: { ...pkg.geometry, links } }, config)
}

/**
 * Add a magazine under `parentLinkName`: a child node that stores cargo and lets it out one item at a time
 * (RigLink.magazine), selected so it can be placed and set up next. It stores `part` (a cargo package of the
 * project). A node of its own, so it is placed with the node's Offset and the move gizmo, and it moves with the node
 * it stands under. A part whose script the panel may write gets Dispense tag control at once, so the magazine works
 * with no code; a part with a script of its own keeps it, and its node Inspector shows the lines to add.
 */
export function addMagazine(ec: AuthoringDeps, packageId: string, parentLinkName: string, part: string): void {
  const pkg = getPackage(packageId)
  if (!pkg || pkg.geometry.kind !== 'rig') return
  if (canWritePlcBehavior(pkg) && afterPanelCompiler(ec, () => addMagazine(ec, packageId, parentLinkName, part))) return
  const links = pkg.geometry.links
  let name = 'magazine'
  for (let n = 2; links.some((l) => l.name === name); n++) name = `magazine-${n}`
  // sized to the product it stores, as Fit to product would: a pitch of its height and a little, a grip area of
  // 0.6 of it, and a way down just clear of the stack
  const r3 = (m: number): number => Math.round(m * 1000) / 1000
  const size = productSize(part) ?? [NEW_ITEM, NEW_ITEM, NEW_ITEM]
  const pitch = r3(size[1] + 0.002)
  const node: RigLink = {
    name,
    parent: parentLinkName,
    shape: defaultShape('frame'),
    offset: [0, 0, 0],
    grip: { zone: { size: [r3(size[0] * 0.6), r3(size[1] * 0.6), r3(size[2] * 0.6)] } },
    array: { copies: DEFAULT_MAGAZINE_CAPACITY, step: [0, pitch, 0], posable: true },
    magazine: { part, startsFull: true, out: 'down', travel: r3(pitch + 0.006) },
  }
  const added: PartPackage = { ...pkg, geometry: { ...pkg.geometry, links: [...links, node] } }
  const driven = canWritePlcBehavior(pkg) ? withMagazinePlc(added, name, DEFAULT_MAGAZINE_CAPACITY) : null
  ec.store.commitPackage('Add magazine', driven ?? added)
  const focused = ec.store.getState().focusedPartId
  if (focused) ec.store.selectRigNode(focused, name)
}

/**
 * Set the panel's PLC control for one magazine node: Dispense tag with `capacity` as the default capacity, or none
 * (null), by writing the behavior script. A script the panel did not write is replaced only after `confirmReplace`.
 */
export function setMagazinePlcControl(ec: AuthoringDeps, packageId: string, linkName: string, capacity: number | null, confirmReplace?: () => boolean): boolean {
  const pkg = getPackage(packageId)
  if (!pkg || pkg.geometry.kind !== 'rig') return false
  if (!canWritePlcBehavior(pkg, confirmReplace)) return false
  if (afterPanelCompiler(ec, () => setMagazinePlcControl(ec, packageId, linkName, capacity, sameScript(pkg)))) return true
  const next = withMagazinePlc(pkg, linkName, capacity)
  if (!next) return false
  ec.store.commitPackage('PLC control', next, { coalesceKey: `plc:${packageId}:${magazineConfigKey(linkName)}` })
  return true
}

/** Remove a magazine node: the node itself, and the panel's control of it. */
export function removeMagazine(ec: AuthoringDeps, packageId: string, linkName: string): void {
  const pkg = getPackage(packageId)
  if (!pkg || pkg.geometry.kind !== 'rig' || !canDeleteRigNode(pkg.geometry, linkName, pkg.scriptLinks)) return
  if (afterCompiler(ec, pkg, t(M.noControl), () => removeMagazine(ec, packageId, linkName))) return
  const off = !isHandEditedPanelScript(pkg.behavior) && readJointPlcConfig(pkg.behavior)?.[magazineConfigKey(linkName)] ? withMagazinePlc(pkg, linkName, null) : pkg
  const base = off ?? pkg
  if (base.geometry.kind !== 'rig') return
  // the node and everything under it, with the joints that drive them, as Delete node does
  const remove = rigSubtree(base.geometry, linkName)
  const links = base.geometry.links.filter((l) => !remove.has(l.name))
  const joints = base.geometry.joints.filter((j) => !remove.has(j.link))
  const edited = withJointPlcScript({ ...base, geometry: { ...base.geometry, links, joints } })
  const reason = brokenBy(pkg, edited)
  if (reason !== undefined) {
    ec.store.showSaveNotice(t(M.notDeleted), t(M.inUse, { name: linkName, reason }))
    return
  }
  ec.store.commitPackage('Remove magazine', edited)
  const focused = ec.store.getState().focusedPartId
  const parent = pkg.geometry.links.find((l) => l.name === linkName)?.parent
  if (focused && parent) ec.store.selectRigNode(focused, parent)
}

/**
 * Set the panel's PLC control for one joint (Two positions with its stroke time, or Spin) or turn it off (null), by
 * writing the behavior script. A script the panel did not write is replaced only after `confirmReplace`.
 */
export function setJointPlcControl(
  ec: AuthoringDeps,
  packageId: string,
  jointName: string,
  mode: JointPlcMode | null,
  confirmReplace?: () => boolean,
): boolean {
  const pkg = getPackage(packageId)
  if (!pkg || pkg.geometry.kind !== 'rig') return false
  if (!canWritePlcBehavior(pkg, confirmReplace)) return false
  if (afterPanelCompiler(ec, () => setJointPlcControl(ec, packageId, jointName, mode, sameScript(pkg)))) return true
  const config = { ...readJointPlcConfig(pkg.behavior) }
  const key = config[jointName]?.key
  if (mode === null) delete config[jointName]
  // a joint already driven keeps its key stem, so its placed copies' tag names stay bound
  else config[jointName] = key ? { ...mode, key } : mode
  const next = panelPackage(pkg, config)
  if (!next) return false
  ec.store.commitPackage('PLC control', next, { coalesceKey: `plc:${packageId}:${jointName}` })
  return true
}

/** The rig edits the Inspector calls, bound to the controller (EditorController.rig, kept off the class itself). */
export function rigEdits(ec: AuthoringDeps) {
  return {
    splitRigMeshNode: (packageId: string, sourceLinkName: string, glbNode: string, parentLinkName: string): boolean =>
      splitRigMeshNode(ec, packageId, sourceLinkName, glbNode, parentLinkName),
    setPiecesLeftOut: (packageId: string, asset: string, names: readonly string[], out: boolean): boolean => setPiecesLeftOut(ec, packageId, asset, names, out),
    setRigJointPivot: (packageId: string, linkName: string, pivot: [number, number, number]): boolean => setRigJointPivot(ec, packageId, linkName, pivot),
    mergeRigPiece: (packageId: string, linkName: string): boolean => mergeRigPiece(ec, packageId, linkName),
    reparentRigLink: (packageId: string, linkName: string, parent: string | undefined): boolean => reparentRigLink(ec, packageId, linkName, parent),
    setJointPlcControl: (packageId: string, jointName: string, mode: JointPlcMode | null, confirmReplace?: () => boolean): boolean =>
      setJointPlcControl(ec, packageId, jointName, mode, confirmReplace),
    addGripArea: (packageId: string, parentLinkName: string): void => addGripArea(ec, packageId, parentLinkName),
    setGripPlcControl: (packageId: string, linkName: string, on: boolean, confirmReplace?: () => boolean): boolean =>
      setGripPlcControl(ec, packageId, linkName, on, confirmReplace),
    addMagazine: (packageId: string, parentLinkName: string, part: string): void => addMagazine(ec, packageId, parentLinkName, part),
    setMagazinePlcControl: (packageId: string, linkName: string, capacity: number | null, confirmReplace?: () => boolean): boolean =>
      setMagazinePlcControl(ec, packageId, linkName, capacity, confirmReplace),
    removeMagazine: (packageId: string, linkName: string): void => removeMagazine(ec, packageId, linkName),
  }
}

/**
 * Reconstruct a part's manifest from its live package so geometry/assets/materials stay the source of
 * truth; validatePart re-bakes the param schema from the behavior, exactly like a hand-authored folder.
 */
export function partManifest(ec: AuthoringDeps, pkg: PartPackage): PackageManifest {
  return manifestOfPackage(pkg)
}

function checkDraft(ec: AuthoringDeps, packageId: string, source: string): ReturnType<typeof validatePart> {
  const pkg = getPackage(packageId)
  if (!pkg) return { ok: false, diagnostics: [{ kind: 'load', message: "The part isn't loaded." }] }
  if (isOipScript(pkg.behavior) && !isOipScript(source))
    return { ok: false, diagnostics: [{ kind: 'load', message: 'Expected an oip declaration.', line: 1, column: 1 }] }
  return validatePart(partManifest(ec, pkg), source)
}

/** A cold compiler load can outlive the package or the editor that requested it. */
function withDraft(ec: AuthoringDeps, packageId: string, source: string, apply: boolean, current?: () => boolean): PartDiagnostic[] | Promise<PartDiagnostic[]> {
  const check = (): PartDiagnostic[] => {
    const result = checkDraft(ec, packageId, source)
    if (apply && result.ok && result.package) ec.store.commitPackage('Edit behavior', result.package)
    return result.diagnostics
  }
  if (isOipScript(source) ? scriptCompilerReady() : legacyJsCompatReady()) return check()
  const pkg = getPackage(packageId)
  const loader = isOipScript(source) ? prepareScriptCompiler() : prepareLegacyJsCompat().then(() => {})
  return loader.then(() => {
    if (current && !current()) return []
    if (pkg !== getPackage(packageId)) return [{ kind: 'load' as const, message: 'The part changed while the compiler loaded. Try again.' }]
    return check()
  }, (error: unknown) => [{ kind: 'load' as const, message: String(error) }])
}

export function validateBehavior(ec: AuthoringDeps, packageId: string, source: string) {
  return withDraft(ec, packageId, source, false)
}

export function editBehavior(ec: AuthoringDeps, packageId: string, source: string, current?: () => boolean) {
  return withDraft(ec, packageId, source, true, current)
}

export async function importPart(
  ec: AuthoringDeps,
  file: string | Uint8Array,
  confirmReplace?: (existingName: string) => boolean,
): Promise<string | null> {
  const res = await importPartFile(ec, file, confirmReplace)
  return 'error' in res ? res.error : null
}

/** importPart, answering with the imported part's id: null when the person declined to replace one already here */
export async function importPartFile(
  ec: AuthoringDeps,
  file: string | Uint8Array,
  confirmReplace?: (existingName: string) => boolean,
): Promise<{ error: string } | { id: string | null }> {
  const res = await (typeof file === 'string' ? parsePartText(file) : parsePartBytes(file))
  if ('error' in res) return { error: res.error }
  const existing = getPackage(res.pkg.id)
  if (existing && confirmReplace && !confirmReplace(existing.name)) return { id: null }
  registerPackage(res.pkg, true)
  ec.store.addUserPackage(res.pkg)
  return { id: res.pkg.id }
}

export function saveAsNewPart(ec: AuthoringDeps, packageId: string): string | null {
  if (ec.readOnly) return null
  const state = ec.store.getState()
  const src = state.userPackages.find((p) => p.id === packageId) ?? getPackage(packageId)
  if (!src) return null
  const own = partIdSuffix()
  // a part made here already carries this client's suffix, which the variant's id puts back once
  const stem = (own !== '' && packageId.endsWith(own) ? packageId.slice(0, -own.length) : packageId).replace(/^[^.]*\./, '') || 'part'
  let n = 1
  let id = `user.${stem}${own}`
  while (hasPackage(id)) id = `user.${stem}-${++n}${own}`
  const name = n === 1 ? `${src.name} (variant)` : `${src.name} (variant ${n})`
  const base = state.bundledPackages.find((b) => b.id === (src.origin?.appPart ?? packageId))
  const pkg = asNewPartFrom(src, id, name, base)
  if (validatePartPackage(pkg).length > 0) return null
  registerPackage(pkg, true)
  ec.store.addUserPackage(pkg)
  return id
}

/**
 * Change a part's own name and catalog category (the definition, not a placed copy's name). Refused for a built-in's
 * copy, whose name is the built-in's (Save as New Part makes one to name). Returns '' or why not.
 */
export function setPartInfo(ec: AuthoringDeps, packageId: string, patch: { name?: string; category?: string }): string {
  if (ec.readOnly) return 'This project is view only.'
  const pkg = getPackage(packageId)
  if (!pkg) return 'This part is not loaded.'
  if (ec.store.getState().bundledPackages.some((b) => b.id === packageId)) return `“${pkg.name}” is a built-in part. Save it as a new part to name your own.`
  const name = patch.name?.trim() ?? pkg.name
  if (name === '') return 'A part needs a name.'
  // a category spelled as the one it already is: a standard name as the app spells it, another as the first part
  // that named it, so a difference of case does not split a tab
  let category = pkg.category
  if (patch.category !== undefined) {
    const named = packageCategory({ category: patch.category })
    if (named.length > 64) return 'A category name can be at most 64 characters.'
    const known = listPackages().find((p) => p.id !== packageId && p.category !== undefined && sameCategory(p.category, named))
    category = known ? packageCategory(known) : named
  }
  if (name === pkg.name && category === pkg.category) return ''
  const next: PartPackage = { ...(name === pkg.name ? pkg : withoutLocalizedNames(pkg)), name }
  if (category !== undefined) next.category = category
  ec.store.commitPackage(name !== pkg.name ? 'Rename part' : 'Change part category', next)
  return ''
}

/** What an import builds a new part from (a URDF robot, a sim-ready model): its name, rig, models, materials and
 *  behavior, and what a sim-ready model also says of itself. */
export interface ImportedPart {
  name: string
  geometry: RigGeometry
  assets?: PartAsset[]
  materials?: PartMaterial[]
  behavior?: string
  /** the id the model asks for; a new id when it is taken */
  id?: string
  category?: string
  description?: string
  attribution?: string
  conveyor?: ConveyorDecl
  ports?: PartPort[]
}

/** New part: a one-box rig, or (`from`) a rig, its models and its behavior that an import built, such as a URDF robot. */

export function createBlankPart(ec: AuthoringDeps, from?: ImportedPart): string | null {
  if (ec.readOnly) return null
  const packageId = addNewPart(ec.store, from)
  // Open the new package as its own scene to author it, reusing the Catalog ✎ throwaway-draft session
  // (editPartPackage → enterPackageEdit): it stamps an origin instance so the rig-node tools are live,
  // but that instance is a draft in the session's own scene, never the document's, and goes on Back.
  // So a new part is added only to the catalog, never to the working scene; it reaches the scene
  // only when the user drags it in (placePart). editPartPackage selects the 'body' root node for us.
  // (Committing a real instance here would durably pollute the scene and the saved project.)
  ec.editPartPackage(packageId)
  return packageId
}

/** A new part in the project's library, without opening it: the one-box template, or `from`. Returns its id. */
export function addNewPart(store: AuthoringDeps['store'], from?: ImportedPart): string {
  // a free package id, skipping any already registered (e.g. a reload that restored user parts)
  let n = store.getState().userPackages.length + 1
  const own = partIdSuffix()
  let packageId = `user.part-${n}${own}`
  while (hasPackage(packageId)) packageId = `user.part-${++n}${own}`
  if (from?.id && !hasPackage(from.id)) packageId = from.id
  const manifest: PackageManifest = {
    id: packageId,
    name: from?.name ?? `My Part ${n}`,
    category: from?.category ?? 'Equipment',
    ...(from?.description ? { description: from.description } : {}),
    ...(from?.attribution ? { attribution: from.attribution } : {}),
    geometry: from?.geometry ?? { kind: 'rig', links: [{ name: 'body', shape: { kind: 'box', size: [0.6, 0.6, 0.6] }, offset: [0, 0.3, 0] }], joints: [] },
    ...(from?.assets?.length ? { assets: from.assets } : {}),
    ...(from?.materials?.length ? { materials: from.materials } : {}),
    ...(from?.conveyor ? { conveyor: from.conveyor } : {}),
    ...(from?.ports?.length ? { ports: from.ports } : {}),
  }
  const pkg = buildPackage(manifest, from?.behavior ?? EMPTY_OIP_PART)
  registerPackage(pkg)
  store.addUserPackage(pkg)
  return packageId
}
