// The Inspector's Stock section for a part that stores cargo (PartPackage.holds): what it stores and how big one is,
// a cell per position showing which hold an item, and Fill / Empty, which place and remove real cargo parts there
// (core/heldStock). A part that declares `holds.fit` also gets Fit, which sizes it to the stored product, and a line
// saying so when its size params no longer match the product. The stock a run starts with is authored like any
// other cargo, so the stopped scene shows it. Authoring only: disabled while the sim runs.

import { emptyHolds, fillHolds, fitHolds, heldItemSize, heldProduct, holdCount, holdFilled, holdOther, holdsFitParams, holdsOf, madeStock, otherStock, setMadeStock } from '../../../core/heldStock'
import { getPackage } from '../../../core/parts/partRegistry'
import type { SceneJSON, SdkPart } from '../../../core/types'
import type { EditorStore } from '../../store/store'
import { defineMessages, t } from '../../../core/i18n'
import { packageNameOf, shownParamLabel } from '../../partText'

const M = defineMessages('inspector.holds', {
  stores: 'Stores: {cargo}',
  size: '{x} × {y} × {z} mm',
  countTip: 'Positions holding a {cargo}, of the ones in use',
  count: 'Stock: {filled} of {positions}',
  cellFull: 'Position {n}: holds a {cargo}',
  cellEmpty: 'Position {n}: empty',
  cellSet: 'Start with {n}',
  made: 'The items are made when the run starts and are gone when it stops. Click a position to start with that many.',
  fillMadeTip: 'Start every run full',
  emptyMadeTip: 'Start every run empty',
  cellOther: 'Position {n}: holds another product',
  other: { one: '{count} item of another product is still in it. Empty removes it.', other: '{count} items of another product are still in it. Empty removes them.' },
  emptyAllTip: 'Remove everything this part holds',
  missing: 'The product {id} is not in this project, so there is nothing to fill it with. Pick another under Stored product, or add that part to the project.',
  fillTip: 'Place a {cargo} in every empty position. They are real parts, parented to this one: what a run starts with',
  fill: 'Fill',
  emptyTip: 'Remove the {cargo}s this part holds',
  empty: 'Empty',
  fit: 'Fit to product',
  fitTip: 'Size this part to one {cargo}: {changes}',
  fitDone: 'Already sized to one {cargo}',
  unfit: 'Sized for a different item than one {cargo}. Fit sizes it to the product.',
  change: '{param} {from} → {to}',
})

const mm = (m: number): number => Math.round(m * 1000)

export function HoldsSection({ store, part, scene, running }: { store: EditorStore; part: SdkPart; scene: SceneJSON; running: boolean }) {
  const h = holdsOf(part)
  const count = h ? holdCount(scene, part) : null
  if (!h || !count) return null
  const product = heldProduct(part, h.pkg, h.holds)
  const loaded = getPackage(product.id) !== undefined
  const cargo = packageNameOf(product.id) ?? product.id
  const size = heldItemSize(part)
  const filled = holdFilled(scene, part)
  // stock placed before the stored product was changed: it takes up positions until Empty removes it
  const other = holdOther(scene, part)
  const otherCount = otherStock(scene, part, h.holds).length
  const free = filled.filter((f, i) => !f && !other[i]).length
  const fit = holdsFitParams(part, size)
  const changes = fit
    ? Object.entries(fit)
        .map(([k, v]) => {
          const spec = h.pkg.params[k]
          const now = part.params[k] ?? spec?.default
          return t(M.change, { param: shownParamLabel(h.pkg, k), from: typeof now === 'number' ? String(now) : '-', to: String(v) })
        })
        .join(', ')
    : ''
  const unfit = fit !== null && Object.keys(fit).length > 0
  // a magazine that makes its own stock: the stock is a number on this placed copy, set here
  const made = madeStock(part)
  const label = h.pkg.name
  // built on the store's current scene, like the Inspector's own update: never a rendered snapshot
  const apply = (verb: string, edit: (s: SceneJSON, id: string) => SceneJSON | null): void => {
    const next = edit(store.getState().scene, part.id)
    if (next) store.commit(`${verb} ${label}`, next)
  }
  return (
    <div className="inspector-holds">
      <div className="inspector-holds-product">
        <span>{t(M.stores, { cargo })}</span>
        {size && <span className="inspector-holds-size">{t(M.size, { x: mm(size[0]), y: mm(size[1]), z: mm(size[2]) })}</span>}
      </div>
      <div className="inspector-holds-count" title={t(M.countTip, { cargo })}>
        {t(M.count, { filled: count.filled, positions: count.positions })}
      </div>
      {filled.length > 0 && (
        <div className="inspector-holds-cells" role="img" aria-label={t(M.count, { filled: count.filled, positions: count.positions })}>
          {filled.map((f, i) => (
            <span
              key={i}
              className={`${f ? 'inspector-holds-cell full' : other[i] ? 'inspector-holds-cell other' : 'inspector-holds-cell'}${made && !running ? ' pick' : ''}`}
              title={made ? t(M.cellSet, { n: i + 1 }) : f ? t(M.cellFull, { n: i + 1, cargo }) : other[i] ? t(M.cellOther, { n: i + 1 }) : t(M.cellEmpty, { n: i + 1 })}
              onClick={made && !running ? () => apply('Stock', (sc, id) => setMadeStock(sc, id, i + 1)) : undefined}
            />
          ))}
        </div>
      )}
      {made && <div className="inspector-hint">{t(M.made)}</div>}
      {!loaded && <div className="inspector-holds-unfit">{t(M.missing, { id: product.id })}</div>}
      {otherCount > 0 && <div className="inspector-holds-unfit">{t(M.other, { count: otherCount })}</div>}
      {unfit && <div className="inspector-holds-unfit">{t(M.unfit, { cargo })}</div>}
      <div className="rig-script-actions">
        <button
          type="button"
          className="array-add"
          disabled={running || free === 0 || !loaded}
          title={made ? t(M.fillMadeTip) : t(M.fillTip, { cargo })}
          onClick={() => apply('Fill', fillHolds)}
        >
          {t(M.fill)}
        </button>
        <button
          type="button"
          className="array-add"
          disabled={running || (count.filled === 0 && otherCount === 0)}
          title={made ? t(M.emptyMadeTip) : otherCount > 0 ? t(M.emptyAllTip) : t(M.emptyTip, { cargo })}
          onClick={() => apply('Empty', emptyHolds)}
        >
          {t(M.empty)}
        </button>
        {fit !== null && (
          <button
            type="button"
            className="array-add"
            disabled={running || !unfit}
            title={unfit ? t(M.fitTip, { cargo, changes }) : t(M.fitDone, { cargo })}
            onClick={() => apply('Fit', fitHolds)}
          >
            {t(M.fit)}
          </button>
        )}
      </div>
    </div>
  )
}
