import { useEffect, useMemo, useState } from 'react'
import { defineMessages, t } from '../../core/i18n'
import { sceneDisplayUnits } from '../../core/scene/sceneUnits'
import type { SceneJSON } from '../../core/types'
import { formatLength } from '../../core/units'
import type { IRenderView } from '../../render/api'

const M = defineMessages('pilotHud', {
  help: 'WASD move · Shift run · E interact · V view · Esc exit',
  helpComment: 'WASD move · Shift run · E interact · V view · K comment · Esc exit',
  headroom: '{height} headroom',
})

/** The clearance under what just stopped the person. Read each frame here and not kept in the store, which would draw
 *  the whole editor again. */
function Headroom({ view, scene }: { view: IRenderView; scene: SceneJSON }) {
  const units = useMemo(() => sceneDisplayUnits(scene), [scene])
  const [headroom, setHeadroom] = useState<string | null>(null)
  useEffect(() => {
    let raf = 0
    const read = (): void => {
      raf = requestAnimationFrame(read)
      const low = view.pilotHeadroom()
      setHeadroom(low === null ? null : t(M.headroom, { height: formatLength(low, units) }))
    }
    read()
    return () => cancelAnimationFrame(raf)
  }, [view, units])
  return headroom && <div className="pilot-headroom" role="status" data-testid="pilot-headroom">{headroom}</div>
}

/** Pilot Mode overlay: a fixed crosshair, a context prompt, the headroom, and a controls hint. */
export function PilotHud({ view, scene, prompt, canComment }: { view: IRenderView | null; scene: SceneJSON; prompt: string | null; canComment: boolean }) {
  return (
    <div className="pilot-hud">
      <div className="pilot-crosshair" />
      {view && <Headroom view={view} scene={scene} />}
      {prompt && (
        <div className="pilot-prompt">
          <kbd>E</kbd> {prompt}
        </div>
      )}
      <div className="pilot-help">{t(canComment ? M.helpComment : M.help)}</div>
    </div>
  )
}
