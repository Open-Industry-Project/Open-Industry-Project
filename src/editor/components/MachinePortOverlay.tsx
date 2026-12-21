import { useEffect, useMemo, useRef } from 'react'
import type { ControllerProgram } from '../../core/controller'
import { defineMessages, t } from '../../core/i18n'
import { quatFromYXZ } from '../../core/math'
import { qApply } from '../../core/rig/rigPose'
import { effectivelyHiddenSet, isAncestor, partsById } from '../../core/scene/hierarchy'
import { machinePortPose } from '../../core/scene/machinePorts'
import type { PartInstance } from '../../core/types'
import type { IRenderView } from '../../render/api'
import type { EditorStore } from '../store/store'

const M = defineMessages('machinePortOverlay', {
  in: '{name} · Infeed',
  out: '{name} · Outfeed',
  both: '{name} · Bidirectional',
})

type Props = { view: IRenderView; store: EditorStore; program: ControllerProgram; parts: PartInstance[] }

export default function MachinePortOverlay({ view, store, program, parts }: Props) {
  const layer = useRef<HTMLDivElement>(null)
  // A transient drag replaces parts at their original indices. Look up only the moving anchors on each frame.
  const markers = useMemo(() => {
    const byId = partsById(parts)
    const hidden = effectivelyHiddenSet(parts, byId)
    const root = program.machineRoot
    if (!root) return []
    return (program.ports ?? []).flatMap((port) => {
      if (!port.physical) return []
      const id = port.physical.anchor ?? root
      const anchor = byId.get(id)
      if (!anchor || hidden.has(id) || !isAncestor(parts, root, id, byId)) return []
      return [{ port, id, index: parts.indexOf(anchor), direction: port.physical.direction }]
    })
  }, [parts, program])
  useEffect(() => {
    const el = layer.current
    if (!el || !markers.length) return
    const project = markers.map(({ port, id, index }, i) => {
      const node = el.children[i] as HTMLElement
      let last: PartInstance | undefined
      let frame: ReturnType<typeof machinePortPose> = null
      return (live: PartInstance[], left: number, top: number) => {
        const anchor = live[index]
        if (anchor !== last) {
          last = anchor
          // Parts have world-space poses. Once membership is checked, the anchor alone defines this frame.
          frame = anchor?.id === id ? machinePortPose([anchor], id, port) : null
        }
        const p = frame && view.worldToScreen(...frame.position)
        node.hidden = !p?.visible
        if (!frame || !p?.visible) return
        const [x, y, z] = frame.position
        const [dx, dy, dz] = qApply(quatFromYXZ(...frame.rotation), [0.1, 0, 0])
        const tip = view.worldToScreen(x + dx, y + dy, z + dz)
        const angle = Math.atan2(tip.y - p.y, tip.x - p.x)
        node.style.transform = `translate(${Math.round(p.x - left)}px, ${Math.round(p.y - top)}px)`
        node.style.setProperty('--port-angle', `${angle}rad`)
      }
    })
    let raf = 0
    const draw = () => {
      raf = requestAnimationFrame(draw)
      const { left, top } = el.getBoundingClientRect()
      const live = store.getState().scene.parts
      for (const place of project) place(live, left, top)
    }
    draw()
    return () => cancelAnimationFrame(raf)
  }, [markers, store, view])

  return <div ref={layer} className="note-layer">
    {markers.map(({ port, direction }) => (
      <div className="machine-port-marker" key={port.name} data-testid="machine-port-marker" hidden>
        <span>{t(M[direction], { name: port.name })}</span>
        <svg width="36" height="14" viewBox="-6 -7 36 14" aria-hidden="true" fill="currentColor">
          <circle r="4" stroke="white" strokeWidth="1.5" />
          <path d="M6 0H26" stroke="currentColor" strokeWidth="3" />
          {direction !== 'in' && <path d="M30 0l-8 -5v10z" />}
          {direction !== 'out' && <path d="M6 0l8 -5v10z" />}
        </svg>
      </div>
    ))}
  </div>
}
