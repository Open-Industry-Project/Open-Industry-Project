// --- the Leave out section of the rig-node editor (rigNode.tsx) ---
// Pieces of an imported model the part does not draw: collision shapes, a sample product. Picked one at a time or
// all those whose name has the typed text in it, and listed so they can be put back (editor/rigLeaveOut.ts).

import { useState } from 'react'
import { parseGlb } from '../../../core/glbBox'
import { defineMessages, t } from '../../../core/i18n'
import { base64ToBytes } from '../../../core/parts/partAssets'
import type { EditorController } from '../../controller'
import type { LeaveOutChoices } from '../../rigLeaveOut'
import { Fold } from './fields'

const M = defineMessages('inspector.rigLeaveOut', {
  leaveOut: 'Leave out',
  hint: 'Click a piece of the model the part should not draw, such as a collision shape or a sample product. The file stays as it is, so it can be put back.',
  filter: 'Name has',
  filterTip: 'Lists only the pieces with this text in their name. Capital letters make no difference.',
  leaveOutTip: 'Leave “{node}” out of the part, with everything under it in the model',
  leaveOutAll: { one: 'Leave out {count} piece', other: 'Leave out {count} pieces' },
  leaveOutAllTip: 'Leave out every piece listed here',
  noMatch: 'No piece has that in its name.',
  nothingLeft: 'That would leave nothing of the model to draw.',
  leftOut: 'Left out',
  putBackTip: 'Draw “{node}” again',
  putAllBack: 'Put all back',
})

/** The glTF JSON of an embedded model, or null for one that is not a GLB, which has no pieces to list. */
export function glbJson(dataBase64: string): ReturnType<typeof parseGlb>['json'] | null {
  const bytes = base64ToBytes(dataBase64)
  if (!bytes) return null
  try {
    return parseGlb(bytes).json
  } catch {
    return null
  }
}

export function LeaveOutSection({
  packageId,
  asset,
  choices: { pieces, leftOut },
  controller,
  editable,
  folds,
  toggle,
}: {
  packageId: string
  asset: string
  choices: LeaveOutChoices
  controller: EditorController | null
  editable: boolean
  folds: Record<string, boolean>
  toggle: (path: string) => void
}) {
  const [filter, setFilter] = useState('')
  const [refused, setRefused] = useState(false)
  if (pieces.length === 0 && leftOut.length === 0) return null
  const wanted = filter.trim().toLowerCase()
  const listed = wanted ? pieces.filter((n) => n.toLowerCase().includes(wanted)) : pieces
  const set = (names: string[], out: boolean): void => {
    const done = controller?.rig.setPiecesLeftOut(packageId, asset, names, out) ?? false
    setRefused(!done)
    // with every match gone the filter would list nothing, so show what is left of the model
    if (done && out && names.length === listed.length) setFilter('')
  }
  return (
    <Fold title={t(M.leaveOut)} path="LeaveOut" collapsed={folds} toggle={toggle}>
      <p className="inspector-hint">{t(M.hint)}</p>
      {pieces.length > 0 && (
        <>
          <label className="field">
            <span className="field-label" title={t(M.filterTip)}>
              {t(M.filter)}
            </span>
            <span className="field-control">
              <input
                type="text"
                value={filter}
                disabled={!editable}
                spellCheck={false}
                autoComplete="off"
                data-testid="leave-out-filter"
                onChange={(e) => {
                  setFilter(e.target.value)
                  setRefused(false)
                }}
              />
            </span>
          </label>
          <div className="glb-chips" data-testid="leave-out-pieces">
            {listed.map((n) => (
              <button key={n} type="button" className="glb-chip" disabled={!editable} title={t(M.leaveOutTip, { node: n })} onClick={() => set([n], true)}>
                {n}
              </button>
            ))}
          </div>
          {wanted && listed.length === 0 && <p className="inspector-hint">{t(M.noMatch)}</p>}
          {wanted && listed.length > 0 && (
            <div className="rig-script-actions">
              <button type="button" className="array-add" data-testid="leave-out-all" disabled={!editable} title={t(M.leaveOutAllTip)} onClick={() => set(listed, true)}>
                {t(M.leaveOutAll, { count: listed.length })}
              </button>
            </div>
          )}
          {refused && <p className="inspector-hint">{t(M.nothingLeft)}</p>}
        </>
      )}
      {leftOut.length > 0 && (
        <>
          <div className="glb-group-label">{t(M.leftOut)}</div>
          <div className="glb-chips" data-testid="left-out-pieces">
            {leftOut.map((n) => (
              <button key={n} type="button" className="glb-chip" disabled={!editable} title={t(M.putBackTip, { node: n })} onClick={() => set([n], false)}>
                {n}
              </button>
            ))}
          </div>
          <div className="rig-script-actions">
            <button type="button" className="array-add" data-testid="put-all-back" disabled={!editable} onClick={() => set(leftOut, false)}>
              {t(M.putAllBack)}
            </button>
          </div>
        </>
      )}
    </Fold>
  )
}
