// --- custom-part panels: runtime diagnostics, PartStatus, PartActions (the rig-node editor is ./rigNode.tsx) ---

import { useCallback, useState, useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'
import type { SdkPart } from '../../../core/types'
import { partDiagnosticsFor, partDiagnosticsRev, subscribePartDiagnostics } from '../../../core/parts/partDiagnostics'
import { getPackage, listPackages } from '../../../core/parts/partRegistry'
import { categoryOrder, packageCategory, PART_CATEGORIES } from '../../../core/parts/partCategory'
import { TextField } from './fields'
import { commandChord, commandDisabledReason, commandEnabledOn, getCommand, isNativeDesktop, runCommandOn } from '../../commands'
import { partCommandIds } from '../../partCommands'
import { preloadBehaviorEditor } from '../behaviorEditorChunk'
import type { EditorStore } from '../../store/store'
import type { EditorController } from '../../controller'
import { EditFileIcon, OverflowIcon, SceneIcon, ScriptIcon } from '../toolbarIcons'
import { ContextMenu, type MenuItem } from './menu'
import { builtInsUpdated } from '../../store/storePackages'
import { builtInUpdateChoices, builtInUpdatedText } from '../builtInUpdate'
import { editedSinceCopied, variantBase } from '../../../core/builtInVersion'
import { defineMessages, t } from '../../../core/i18n'

const M = defineMessages('inspector.rig', {
  editorNotReady: 'The editor is not ready.',
  lockedWhy: 'A built-in part keeps its name. Save as New Part makes a copy you can name.',
  name: 'Name',
  nameTip: "The part's name: its catalog card, and the type every placed copy shows",
  categoryTip: 'The catalog tab this part is listed under. Type a new name to start a tab of its own.',
  category: 'Category',
  buildError: 'Latest edit failed validation (the last working version is still active): {error}',
  partFallback: 'part',
  variantChanged: "Made from the app's {name}, which the app has updated since. This part keeps what it was made with.",
  variantSame: "Made from the app's {name}.",
  notLoaded: "Part “{id}” isn't loaded.",
  closeScene: 'Close Part Editor: back to the full scene',
  openScene: 'Open Part Editor',
  openSceneRig: 'Open Part Editor: its {links} nodes and {joints} joints become rows in the Scene dock',
  editBehavior: "Edit Behavior: the part's script, which drives it while the simulation runs (ctx.setJoint, params, sensors…)",
  partEditor: 'Part Editor',
  more: 'More part actions',
  viewOnly: 'View only: editing is disabled on this link',
  withChord: '{tip} ({chord})',
  saveAsNew: 'Save as New Part: a copy of this part under its own name, to change beside the original. Placed parts are unchanged',
  openExternal: "Open this part's behavior file in your own editor. What you save there comes back into the app.",
  reveal: "Show this part's behavior file in the file manager.",
  publish: 'Publish to Part Library: send this part for listing, as a pull request from your GitHub account',
  putOnShelf: 'Put on Shelf: keep this part on the parts shelf, for other projects to place and update from',
})

/**
 * Live runtime problems for one placed part (core/parts/partDiagnostics): a step()/geometry() that threw, a
 * compile failure at attach, an unknown commanded joint/lamp name. The build-time half (validatePart) is
 * `buildError` in PartStatus; this is the sim-run half - a part frozen at its last-good output now
 * explains itself where the author is looking. Subscribes to the diagnostics store (new entries + clears;
 * per-tick repeat counts stay silent by design), so it live-updates while the sim runs.
 */
function PartRuntimeDiagnostics({ partId }: { partId: string }) {
  const subscribe = useCallback((onChange: () => void) => subscribePartDiagnostics(onChange), [])
  useSyncExternalStore(subscribe, partDiagnosticsRev)
  const diags = partDiagnosticsFor(partId)
  if (diags.length === 0) return null
  return (
    <>
      {diags.map((d) => (
        <p key={`${d.source} ${d.message}`} className="inspector-hint rig-error">
          [{d.source}] {d.message}
          {d.count > 1 ? ` (×${d.count})` : ''}
        </p>
      ))}
    </>
  )
}

/**
 * The part's own name and catalog category, shown in place of the copy's Name field when the copy on screen is a
 * Part Editor session's throwaway: its own name would be dropped on Back, and the name an author wants to set
 * there is the part's. A built-in's copy keeps the built-in's name, so its fields are read-only.
 */
export function PartInfoFields({ packageId, builtIn, controller }: { packageId: string; builtIn: boolean; controller: EditorController | null }) {
  const pkg = getPackage(packageId)
  const [problem, setProblem] = useState('')
  // a refused name leaves the field holding what was typed; a new key puts the stored name back
  const [reset, setReset] = useState(0)
  if (!pkg) return null
  const apply = (patch: { name?: string; category?: string }): void => {
    const why = controller ? controller.setPartInfo(packageId, patch) : t(M.editorNotReady)
    setProblem(why)
    if (why !== '') setReset((n) => n + 1)
  }
  const locked = builtIn || !controller
  const lockedWhy = t(M.lockedWhy)
  return (
    <>
      <TextField
        key={reset}
        label={t(M.name)}
        value={pkg.name}
        tooltip={builtIn ? lockedWhy : t(M.nameTip)}
        disabled={locked}
        onCommit={(v) => apply({ name: v })}
      />
      {/* any name: the categories other parts name are offered, so a typo does not quietly start a new tab */}
      <TextField
        key={`category-${reset}`}
        label={t(M.category)}
        value={packageCategory(pkg)}
        tooltip={builtIn ? lockedWhy : t(M.categoryTip)}
        disabled={locked}
        list="part-category-names"
        testid="part-category"
        extra={
          <datalist id="part-category-names">
            {categoryOrder([...PART_CATEGORIES, ...listPackages().map(packageCategory)]).map((c) => (
              <option key={c} value={c} />
            ))}
          </datalist>
        }
        onCommit={(v) => apply({ category: v })}
      />
      {problem !== '' && (
        <p className="inspector-hint rig-error" role="status" data-testid="part-info-problem">
          {problem}
        </p>
      )}
    </>
  )
}

/**
 * What is wrong with, or new about, a custom part:the latest blocked edit, problems raised while the sim runs, a
 * built-in the app has changed since this project took its copy, a package that isn't loaded. Shown under the
 * Inspector's header (a placed part's and a rig node's alike) beside the "Operated by Use" banner: these are the
 * selection's state, read before its fields.
 */
export function PartStatus({ part, store, controller, buildError }: { part: SdkPart; store: EditorStore; controller: EditorController | null; buildError?: string }) {
  const pkg = getPackage(part.packageId)
  // has this project changed its copy (what taking the app's version would discard)?
  const ownCopy = store.getState().userPackages.find((p) => p.id === part.packageId)
  const editedHere = ownCopy !== undefined && editedSinceCopied(ownCopy)
  // a variant made from a built-in ("Save as New Part"): what it came from, and whether that has moved on since
  const variant = ownCopy ? variantBase(ownCopy, store.getState().bundledPackages) : undefined
  return (
    <>
      {/* a blocked/failed package edit (store.commitPackage validation, or a desktop build failure): echo the
          ⚠ badge's diagnostics right where the author is editing, not just on the catalog card */}
      {buildError && (
        <p className="inspector-hint rig-error">{t(M.buildError, { error: buildError })}</p>
      )}
      {/* the runtime half: problems raised while the sim runs (throwing step(), unknown joint, …) */}
      <PartRuntimeDiagnostics partId={part.id} />
      {/* this project's version of a built-in the app has changed since: which one to use (builtInUpdate.ts) */}
      {controller && builtInsUpdated(store.getState()).has(part.packageId) && (
        <div className="inspector-hint rig-builtin-updated" data-testid="inspector-builtin-updated">
          <p>{builtInUpdatedText(pkg?.name ?? t(M.partFallback), editedHere)}</p>
          <div className="rig-script-actions">
            {builtInUpdateChoices(controller, part.packageId, pkg?.name ?? t(M.partFallback), editedHere).map((c) => (
              <button key={c.testid} type="button" className="array-add" data-testid={c.testid} title={c.title} disabled={store.getState().readOnly} onClick={c.onClick}>
                {c.label}
              </button>
            ))}
          </div>
        </div>
      )}
      {variant && (
        <p className="inspector-hint" data-testid="inspector-variant-of">
          {t(variant.changedSince ? M.variantChanged : M.variantSame, { name: variant.base.name })}
        </p>
      )}
      {!pkg && <p className="inspector-hint">{t(M.notLoaded, { id: part.packageId })}</p>}
    </>
  )
}

/** The commands used often enough to be icons in the header row. The rest go in its "⋯" menu. */
const ROW_ICONS: Record<string, () => ReactNode> = {
  'part.openScene': () => <SceneIcon />,
  'part.closeScene': () => <SceneIcon />,
  'part.editBehavior': () => <ScriptIcon />,
  'part.openExternal': () => <EditFileIcon />,
}

/** The commands that stay, greyed, when they cannot run. The rest are left out where they cannot apply. */
const ALWAYS_SHOWN = new Set(['part.openScene', 'part.closeScene', 'part.editBehavior', 'part.saveAsNew'])

/**
 * What can be done with a custom part, for the Inspector header's right end (InspectorHeader `actions`): the commands
 * of partCommandIds, in its order, aimed at this part. The ones used most are icons (Part Editor, Edit Behavior, and
 * on the desktop Open in External Editor). The rest are in a "⋯" menu, so the row stays short in a narrow dock. The
 * Part Editor button is a toggle with one name, pressed while this part is open in it. A greyed button or item says
 * why in its tooltip, and a tooltip names the command's key when it has one. A failure flashes over the viewport, as
 * from every surface.
 */
export function PartActions({ part, focused, readOnly }: { part: SdkPart; focused: boolean; readOnly: boolean }) {
  const [menuAt, setMenuAt] = useState<{ x: number; y: number } | null>(null)
  const target = { partId: part.id }
  const geometry = getPackage(part.packageId)?.geometry
  const openTitle = geometry?.kind === 'rig' ? t(M.openSceneRig, { links: geometry.links.length, joints: geometry.joints.length }) : t(M.openScene)
  const titles: Record<string, string> = {
    'part.openScene': openTitle,
    'part.closeScene': t(M.closeScene),
    'part.editBehavior': t(M.editBehavior),
    'part.saveAsNew': t(M.saveAsNew),
    'part.openExternal': t(M.openExternal),
    'part.reveal': t(M.reveal),
    'part.publish': t(M.publish),
    'part.putOnShelf': t(M.putOnShelf),
  }
  const shown = partCommandIds(focused)
    .filter((id) => isNativeDesktop() || !getCommand(id)?.shellOnly)
    .map((id) => ({ id, enabled: commandEnabledOn(id, target) }))
    .filter((c) => c.enabled || ALWAYS_SHOWN.has(c.id))
  const titleOf = (id: string, enabled: boolean): string => {
    if (!enabled) return commandDisabledReason(id) ?? (readOnly ? t(M.viewOnly) : titles[id] ?? id)
    const cmd = getCommand(id)
    const chord = cmd ? commandChord(cmd) : ''
    return chord ? t(M.withChord, { tip: titles[id] ?? id, chord }) : (titles[id] ?? id)
  }
  const inMenu = shown.filter((c) => !ROW_ICONS[c.id])
  const menuItems: MenuItem[] = inMenu.map(({ id, enabled }) => ({
    label: getCommand(id)?.label ?? id,
    disabled: !enabled,
    title: titleOf(id, enabled),
    testid: `part-action-${id}`,
    onClick: () => runCommandOn(id, target),
  }))
  return (
    <>
      {shown
        .filter((c) => ROW_ICONS[c.id])
        .map(({ id, enabled }) => {
          const editorToggle = id === 'part.openScene' || id === 'part.closeScene'
          return (
            <button
              key={id}
              type="button"
              className="inspector-head-action"
              aria-label={editorToggle ? t(M.partEditor) : (getCommand(id)?.label ?? id)}
              aria-pressed={editorToggle ? focused : undefined}
              title={titleOf(id, enabled)}
              disabled={!enabled}
              onPointerEnter={id === 'part.editBehavior' ? () => preloadBehaviorEditor() : undefined}
              onClick={() => runCommandOn(id, target)}
            >
              {ROW_ICONS[id]!()}
            </button>
          )
        })}
      {inMenu.length > 0 && (
        <button
          type="button"
          className="inspector-head-action"
          aria-label={t(M.more)}
          aria-haspopup="menu"
          aria-expanded={menuAt !== null}
          title={t(M.more)}
          data-testid="part-actions-more"
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect()
            setMenuAt(menuAt ? null : { x: r.left, y: r.bottom + 2 })
          }}
        >
          <OverflowIcon size={12} />
        </button>
      )}
      {menuAt && <ContextMenu x={menuAt.x} y={menuAt.y} items={menuItems} onClose={() => setMenuAt(null)} />}
    </>
  )
}
