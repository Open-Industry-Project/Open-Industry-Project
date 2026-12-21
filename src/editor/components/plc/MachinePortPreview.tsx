import type { MachinePort } from '../../../core/controller'
import { partQuat } from '../../../core/frame'
import { defineMessages, t } from '../../../core/i18n'
import { quatFromYXZ } from '../../../core/math'
import { partFootprint } from '../../../core/parts/partGeometry'
import { qApply, type Vec3 } from '../../../core/rig/rigPose'
import { subtreeIds } from '../../../core/scene/hierarchy'
import { machinePortPose } from '../../../core/scene/machinePorts'
import type { PartInstance } from '../../../core/types'

const M = defineMessages('machinePortPreview', {
  top: 'Top view of equipment and transfer direction',
  elevation: '{name} · elevation {height} m',
  moved: '{name} · elevation {before} → {after} m',
  original: 'Before alignment',
  scale: 'Top view · +X right, +Z down',
})

type Endpoint = { root: string; name: string; port: MachinePort }
type Point = [number, number]

// A part's footprint can be offset from its origin. Project its midplane in world space.
function projected(parts: PartInstance[], end: Endpoint) {
  const pose = machinePortPose(parts, end.root, end.port)
  if (!pose) return null
  const ids = new Set(subtreeIds(parts, [end.root]))
  const polygons: Point[][] = []
  for (const part of parts) {
    if (!ids.has(part.id) || part.type === 'group') continue
    const fp = partFootprint(part)
    const rotation = partQuat(part)
    const corners: Point[] = []
    for (const [x, z] of [[-1, -1], [1, -1], [1, 1], [-1, 1]] as const) {
      const offset = qApply(rotation, [(fp.cx ?? 0) + x * fp.hx, (fp.y0 + fp.y1) / 2, (fp.cz ?? 0) + z * fp.hz])
      corners.push([part.position[0] + offset[0], part.position[2] + offset[2]])
    }
    polygons.push(corners)
  }
  const rotation = quatFromYXZ(...pose.rotation)
  const project = (v: Vec3): Point => {
    const [x, , z] = qApply(rotation, v)
    return [pose.position[0] + x, pose.position[2] + z]
  }
  const half = (end.port.physical?.width ?? 0) / 2
  const face = [project([0, 0, -half]), project([0, 0, half])]
  const [x, , z] = qApply(rotation, [1, 0, 0])
  return { polygons, face, origin: project([0, 0, 0]), yaw: Math.atan2(z, x) * 180 / Math.PI, height: pose.position[1].toFixed(3), end }
}

/** The ghost and the proposed placement use the same scale and the same scene transforms as Connect. */
export function MachinePortPreview({ parts, a, b, after }: { parts: PartInstance[]; a: Endpoint; b?: Endpoint; after?: PartInstance[] }) {
  if (!a.port.physical) return null
  let fixed, before, moved
  try {
    fixed = projected(parts, a)
    before = b?.port.physical ? projected(parts, b) : null
    moved = b?.port.physical && after ? projected(after, b) : null
  } catch (e) {
    return <span className="props-error">{String(e)}</span>
  }
  if (!fixed) return null
  const layers = [before && moved ? before : null, fixed, moved ?? before]
  const points = layers.flatMap((p) => p ? [...p.polygons.flat(), ...p.face, p.origin] : [])
  let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity
  for (const [x, z] of points) {
    x0 = Math.min(x0, x)
    x1 = Math.max(x1, x)
    z0 = Math.min(z0, z)
    z1 = Math.max(z1, z)
  }
  const scale = Math.min(486 / Math.max(0.1, x1 - x0), 96 / Math.max(0.1, z1 - z0))
  const xy = ([x, z]: Point) => `${280 + scale * (x - (x0 + x1) / 2)},${80 + scale * (z - (z0 + z1) / 2)}`
  return <figure className="machine-plan" data-testid="machine-join-preview">
    <svg viewBox="0 0 560 160" role="img" aria-label={t(M.top)}>
      {layers.map((p, i) => {
        if (!p) return null
        const direction = p.end.port.physical?.direction
        return <g key={i} className={['machine-ghost', 'machine-fixed', 'machine-moved'][i]}>
          <title>{p.end.name}</title>
          {p.polygons.map((poly, j) => <polygon key={j} points={poly.map(xy).join(' ')} />)}
          <polyline points={p.face.map(xy).join(' ')} stroke="currentColor" strokeWidth={3} />
          <g transform={`translate(${xy(p.origin)}) rotate(${p.yaw})`}>
            <circle r={4} fill="currentColor" />
            <path d="M-25 0H-5" stroke="currentColor" strokeWidth={2.5} />
            {direction !== 'in' && <path d="M-5 0l-9 -6v12z" fill="currentColor" />}
            {direction !== 'out' && <path d="M-28 0l9 -6v12z" fill="currentColor" />}
          </g>
        </g>
      })}
    </svg>
    <figcaption>
      <span className="machine-fixed">{t(M.elevation, { name: a.name, height: fixed.height })}</span>
      {before && <span className="machine-moved">{moved
        ? t(M.moved, { name: before.end.name, before: before.height, after: moved.height })
        : t(M.elevation, { name: before.end.name, height: before.height })}</span>}
      {before && moved && <span className="machine-ghost">{t(M.original)}</span>}
      <span className="ctl-dim">{t(M.scale)}</span>
    </figcaption>
  </figure>
}
