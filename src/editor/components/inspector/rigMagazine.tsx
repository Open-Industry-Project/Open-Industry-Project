// --- the Magazine section of the rig-node editor (rigNode.tsx) ---
// A magazine node (core RigLink.magazine): a node that stores real cargo, one item per position, and lets it out one
// at a time. A node without one offers to add one as a child node, so the magazine is placed and moved like any
// other node and moves with the node it stands under (a shaft on a lifting unit). The host runs it, so the part
// needs no code: Dispense tag writes the behavior that wires it to a PLC. Loaded with the rig-node editor.

import { isOipScript } from '../../../core/parts/oipSource'
import type { SdkPart } from '../../../core/types'
import { productSize } from '../../../core/heldStock'
import { isCargoPackage, MAGAZINE_OUTS } from '../../../core/parts/partPackage'
import type { MagazineOut, RigLink, RigMagazine } from '../../../core/parts/partPackage'
import { getPackage, listPackages } from '../../../core/parts/partRegistry'
import { DEFAULT_MAGAZINE_CAPACITY, isHandEditedPanelScript, MAX_MAGAZINE_CAPACITY, type MagazineTag } from '../../jointPlcControl'
import type { EditorController } from '../../controller'
import { BoolRow, Fold, NumberField } from './fields'
import { defineMessages, t } from '../../../core/i18n'
import { packageNameOf } from '../../partText'

/** The lines that ask the magazine `link` for an item, in the language the part's script is written in. */
const codeFor = (link: string, behavior: string): string =>
  isOipScript(behavior)
    ? `input dispense: bool = "";\noutput count: int = "";\ncomponent magazine { magazine: ${JSON.stringify(link)},\n  dispenseTagParam: "dispense", countTagParam: "count" };`
    : `step(ctx) {\n  if (true) ctx.dispense(${JSON.stringify(link)})\n  const count = ctx.magazine(${JSON.stringify(link)}).count\n},`

const M = defineMessages('inspector.rigMagazine', {
  title: 'Magazine',
  none: 'A magazine stores real cargo, one item per position, and lets it out one at a time. It is added as a node under this one, so it moves with it: under a node a joint moves, the stored items move too.',
  noParts: 'This project has no cargo part to store. Add one from the Parts dock, or import a product.',
  add: 'Add magazine',
  addTip: 'Add a node under this one that stores cargo and lets it out one item at a time',
  product: 'Stored product',
  productTip: 'The cargo part the magazine holds. With Dispense tag, each placed copy can pick another under Stored product.',
  capacity: 'Amount',
  capacityTip: 'How many items a full magazine holds: its number of positions. The view shows one item in each.',
  capacityPlcTip: 'How many items a full magazine holds. This is the default: each placed copy can set its own under Capacity.',
  capacityOwn: "The part's own script sets the amount, with the param {param} (now {count}).",
  startsFull: 'Starts full',
  startsFullTip: 'A run starts with an item in every position. The items are made as the run starts and are gone when it stops, so no stock needs placing in the scene. Off, a run starts with only the stock placed in the scene (Fill, in the Stock section of a placed copy).',
  test: 'Test dispense',
  testTip: 'Let one item out now. If the simulation is stopped, it starts first. Nothing is added to the scene.',
  pitch: 'Pitch',
  pitchTip: "The distance from one stored item to the next: the height of one item and a little more. The items stand along the node's Y, so turn the node to stack another way.",
  out: 'Dispense direction',
  outTip: "Which way the first item leaves, in the node's own frame. Down: it is taken down past the stack and let go, so it falls. A side: it is taken out of that side and let go beside the stack.",
  outDown: 'Down',
  outXPlus: 'Side +X',
  outXMinus: 'Side -X',
  outZPlus: 'Side +Z',
  outZMinus: 'Side -Z',
  travel: 'Travel',
  travelTip: 'How far the item is taken before it is let go. Down: a little more than the pitch, so it is clear of the stack. A side: the length of the item on that side, so it is clear of the others.',
  speed: 'Speed',
  speedTip: 'How fast an item moves out. The others move up behind it at the same speed, unless Move time is set.',
  moveTime: 'Move time',
  moveTimeTip: 'How long the items left take to move one position after one has gone out. 0 moves them at Speed, which over a small pitch is too quick to see.',
  fit: 'Fit to product',
  fitTip: 'Set the pitch, the travel and the grip area from the size of the stored product: {x} × {y} × {z} mm',
  fitNone: 'The stored product is not in this project, so its size is not known.',
  plcControl: 'PLC control',
  plcTip: 'How a PLC asks this magazine for an item without code. Dispense tag writes the behavior script for you; None leaves the script to you.',
  plcNone: 'None (behavior code)',
  plcTag: 'Dispense tag',
  plcSteps: 'To connect it to a PLC: place the part in the scene, select it, and under Comms type the name of a PLC variable in each of these fields.',
  plcField: 'Comms field',
  plcType: 'Type',
  plcMeaning: 'What it does',
  plcDispense: 'Dispense',
  plcDispenseDoes: 'The program writes it. Each change from FALSE to TRUE lets one item out.',
  plcCount: 'Count',
  plcCountDoes: 'The program reads it: how many items are left.',
  plcEmpty: 'Empty',
  plcEmptyDoes: 'The program reads it: TRUE when the magazine is out of items.',
  plcExample: 'Example, with the fields set to MagDispense and MagEmpty. One item comes out each time Start goes TRUE, unless the magazine is empty:',
  plcAlso: 'Stored product, Capacity and the starting amount (Stock) are also set on the placed part.',
  plcReplace: 'This part has its own behavior script. Dispense tag writes a new one in its place, and placed copies lose the values and tag names of its params. Setting PLC control back to None brings your script back, but not those values. Continue?',
  plcReplaceEdited: 'You have edited the script the Part Editor wrote for this part. Changing PLC control writes it again without your edits. Undo brings them back. Continue?',
  codeHint: 'Without PLC control, the behavior asks for an item with these lines:',
  remove: 'Remove magazine',
})

const OUT_LABEL: Record<MagazineOut, keyof typeof M> = { down: 'outDown', xPlus: 'outXPlus', xMinus: 'outXMinus', zPlus: 'outZPlus', zMinus: 'outZMinus' }

const mm = (m: number): number => Math.round(m * 1000)
const r3 = (m: number): number => Math.round(m * 1000) / 1000
/** between two stored items, m */
const GAP = 0.002

export function MagazineSection({
  part,
  link,
  controller,
  canWritePlc,
  canRemove,
  plc,
  folds,
  toggle,
}: {
  part: SdkPart
  link: RigLink
  controller: EditorController | null
  canWritePlc: boolean
  canRemove: boolean
  /** the panel-written behavior drives this node's magazine (jointPlcControl.ts Dispense tag), or null */
  plc: MagazineTag | null
  folds: Record<string, boolean>
  toggle: (path: string) => void
}) {
  const editable = controller !== null
  const mag = link.magazine
  const cargoParts = listPackages()
    .filter((p) => isCargoPackage(p) && p.id !== part.packageId)
    .sort((a, b) => a.name.localeCompare(b.name))
  if (!mag) {
    // a magazine node's own children are its zones, never another magazine
    if (link.grip || link.array) return null
    return (
      <Fold title={t(M.title)} path="Magazine" collapsed={folds} toggle={toggle}>
        <p className="inspector-hint">{cargoParts.length > 0 ? t(M.none) : t(M.noParts)}</p>
        <div className="rig-script-actions">
          <button
            type="button"
            className="array-add"
            data-testid="add-magazine"
            disabled={!editable || cargoParts.length === 0}
            title={t(M.addTip)}
            onClick={() => controller?.rig.addMagazine(part.packageId, link.name, cargoParts[0]!.id)}
          >
            {t(M.add)}
          </button>
        </div>
      </Fold>
    )
  }
  const set = (next: RigMagazine): void => controller?.editRigLink(part.packageId, link.name, { magazine: next })
  // the pitch is the length of the row's step, whichever way the row runs in the node's frame
  const step = link.array?.step ?? [0, 0, 0]
  const pitch = Math.hypot(step[0], step[1], step[2])
  const stepOf = (len: number): [number, number, number] => (pitch > 1e-9 ? [(step[0] / pitch) * len, (step[1] / pitch) * len, (step[2] / pitch) * len] : [0, len, 0])
  // a param of the part sets the pitch: an edit here would be overwritten on each placed copy
  const pitchOwned = !!link.array?.stepParams?.length
  const size = productSize(mag.part)
  const out = mag.out ?? 'down'
  const fit = (): void => {
    if (!size) return
    const side = out === 'xPlus' || out === 'xMinus' ? size[0] : out === 'zPlus' || out === 'zMinus' ? size[2] : 0
    const p = r3(size[1] + GAP)
    controller?.editRigLink(part.packageId, link.name, {
      step: stepOf(p),
      grip: { ...link.grip, zone: { ...link.grip?.zone, size: [r3(size[0] * 0.6), r3(size[1] * 0.6), r3(size[2] * 0.6)] } },
      magazine: { ...mag, travel: r3(side > 0 ? side + 0.02 : p + 0.006) },
    })
  }
  const setPlc = (capacity: number | null): void => {
    controller?.rig.setMagazinePlcControl(part.packageId, link.name, capacity, () => window.confirm(t(isHandEditedPanelScript(getPackage(part.packageId)?.behavior ?? '') ? M.plcReplaceEdited : M.plcReplace)))
  }
  const countParam = link.array?.count ?? ''
  // the amount: a fixed number on the node, or a param of the part (the panel's script declares it, or the author's)
  const copies = link.array?.copies
  const setAmount = (v: number): void => {
    const n = Math.max(1, Math.min(MAX_MAGAZINE_CAPACITY, Math.round(v)))
    if (plc) setPlc(n)
    else controller?.editRigLink(part.packageId, link.name, { copies: n })
  }
  const paramCount = countParam ? part.params[countParam] : undefined
  // Let one item out. Stopped: the request is kept for the run it starts (SimClient.dispense), so nothing is
  // written to the document and nothing waits on a timer
  const test = (): void => {
    if (!controller) return
    controller.sim.dispense(part.id, link.name)
    if (!controller.store.getState().running) controller.run()
  }
  return (
    <Fold title={t(M.title)} path="Magazine" collapsed={folds} toggle={toggle}>
      <label className="field">
        <span className="field-label" title={t(M.productTip)}>
          {t(M.product)}
        </span>
        <span className="field-control">
          <select className="rig-select" data-testid="magazine-product" value={mag.part} disabled={!editable} onChange={(e) => set({ ...mag, part: e.target.value })}>
            {!cargoParts.some((p) => p.id === mag.part) && <option value={mag.part}>{packageNameOf(mag.part) ?? mag.part}</option>}
            {cargoParts.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </span>
      </label>
      {plc || copies !== undefined ? (
        <NumberField label={t(M.capacity)} unit="" tooltip={plc ? t(M.capacityPlcTip) : t(M.capacityTip)} value={plc ? plc.capacity : (copies ?? 1)} decimals={0} step={1} min={1} max={MAX_MAGAZINE_CAPACITY} disabled={!editable} testId="magazine-amount" onCommit={setAmount} />
      ) : (
        <p className="inspector-hint" data-testid="magazine-capacity-own">
          {t(M.capacityOwn, { param: countParam, count: typeof paramCount === 'number' ? paramCount : '-' })}
        </p>
      )}
      <BoolRow label={t(M.startsFull)} checked={mag.startsFull === true} disabled={!editable} tooltip={t(M.startsFullTip)} onChange={(on) => set({ ...mag, startsFull: on })} />
      <NumberField label={t(M.pitch)} unit="m" tooltip={t(M.pitchTip)} value={pitch} decimals={3} step={0.001} min={0.001} disabled={!editable || pitchOwned} onCommit={(v) => controller?.editRigLink(part.packageId, link.name, { step: stepOf(Math.max(0.001, v)) })} />
      <label className="field">
        <span className="field-label" title={t(M.outTip)}>
          {t(M.out)}
        </span>
        <span className="field-control">
          <select className="rig-select" data-testid="magazine-out" value={out} disabled={!editable} onChange={(e) => set({ ...mag, out: e.target.value as MagazineOut })}>
            {MAGAZINE_OUTS.map((o) => (
              <option key={o} value={o}>
                {t(M[OUT_LABEL[o]] as typeof M.outDown)}
              </option>
            ))}
          </select>
        </span>
      </label>
      <NumberField label={t(M.travel)} unit="m" tooltip={t(M.travelTip)} value={mag.travel} decimals={3} step={0.001} min={0} disabled={!editable || !!mag.travelParam} testId="magazine-travel" onCommit={(v) => set({ ...mag, travel: Math.max(0, v) })} />
      <NumberField label={t(M.speed)} unit="m/s" tooltip={t(M.speedTip)} value={mag.speed ?? 0.3} decimals={2} step={0.01} min={0.01} disabled={!editable || !!mag.speedParam} onCommit={(v) => set({ ...mag, speed: Math.max(0.01, v) })} />
      <NumberField
        label={t(M.moveTime)}
        unit="s"
        tooltip={t(M.moveTimeTip)}
        value={mag.moveTime ?? 0}
        decimals={2}
        step={0.05}
        min={0}
        max={60}
        disabled={!editable}
        onCommit={(v) => {
          const next = { ...mag }
          if (v > 0) next.moveTime = Math.min(60, v)
          else delete next.moveTime
          set(next)
        }}
      />
      <div className="rig-script-actions">
        <button
          type="button"
          className="array-add"
          data-testid="magazine-fit"
          disabled={!editable || !size || pitchOwned}
          title={size ? t(M.fitTip, { x: mm(size[0]), y: mm(size[1]), z: mm(size[2]) }) : t(M.fitNone)}
          onClick={fit}
        >
          {t(M.fit)}
        </button>
        <button type="button" className="array-add" data-testid="magazine-test" disabled={!controller} title={t(M.testTip)} onClick={test}>
          {t(M.test)}
        </button>
      </div>
      <label className="field">
        <span className="field-label" title={t(M.plcTip)}>
          {t(M.plcControl)}
        </span>
        <span className="field-control">
          <select className="rig-select" data-testid="magazine-plc-control" value={plc ? 'tag' : 'none'} disabled={!canWritePlc} onChange={(e) => setPlc(e.target.value === 'tag' ? (copies ?? DEFAULT_MAGAZINE_CAPACITY) : null)}>
            <option value="none">{t(M.plcNone)}</option>
            <option value="tag">{t(M.plcTag)}</option>
          </select>
        </span>
      </label>
      {plc ? (
        <div data-testid="magazine-plc-hint">
          <p className="inspector-hint">{t(M.plcSteps)}</p>
          <table className="rig-tags">
            <thead>
              <tr>
                <th>{t(M.plcField)}</th>
                <th>{t(M.plcType)}</th>
                <th>{t(M.plcMeaning)}</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>{t(M.plcDispense)}</td>
                <td>{'BOOL' /* i18n-ok: IEC type name */}</td>
                <td>{t(M.plcDispenseDoes)}</td>
              </tr>
              <tr>
                <td>{t(M.plcCount)}</td>
                <td>{'INT' /* i18n-ok: IEC type name */}</td>
                <td>{t(M.plcCountDoes)}</td>
              </tr>
              <tr>
                <td>{t(M.plcEmpty)}</td>
                <td>{'BOOL' /* i18n-ok: IEC type name */}</td>
                <td>{t(M.plcEmptyDoes)}</td>
              </tr>
            </tbody>
          </table>
          <p className="inspector-hint">{t(M.plcExample)}</p>
          {/* i18n-ok: Structured Text, as a program spells it */}
          <pre className="rig-code" data-testid="magazine-plc-example">{'MagDispense := Start AND NOT MagEmpty;'}</pre>
          <p className="inspector-hint">{t(M.plcAlso)}</p>
        </div>
      ) : (
        <>
          <p className="inspector-hint" data-testid="magazine-code-hint">
            {t(M.codeHint)}
          </p>
          {/* i18n-ok: behavior code, as the script spells it */}
          <pre className="rig-code" data-testid="magazine-code">{codeFor(link.name, getPackage(part.packageId)?.behavior ?? '')}</pre>
        </>
      )}
      <div className="rig-script-actions">
        <button type="button" className="array-add" data-testid="remove-magazine" disabled={!canRemove} onClick={() => controller?.rig.removeMagazine(part.packageId, link.name)}>
          {t(M.remove)}
        </button>
      </div>
    </Fold>
  )
}
