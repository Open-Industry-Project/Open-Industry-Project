import { describe, expect, it } from 'vitest'
import { pushGizmo } from './gizmo'
import type { EditorController } from '../controller'
import type { EditorState, LiveCargoPose } from '../store/store'
import type { GizmoState } from '../../render/api'
import { SCENE_VERSION } from '../../core/types'
import type { PartInstance } from '../../core/types'

function cargoPart(id: string, position: [number, number, number]): PartInstance {
  return {
    id,
    type: 'part',
    packageId: 'oip.box',
    position,
    rotationY: 0,
    params: { length: 0.4, width: 0.4, height: 0.4, color: '#c88c4b' },
  } as unknown as PartInstance
}

function staticPart(id: string, position: [number, number, number]): PartInstance {
  return {
    id,
    type: 'part',
    packageId: 'oip.push-button',
    position,
    rotationY: 0,
    params: {},
  } as unknown as PartInstance
}

function harness(parts: PartInstance[], liveCargo: Map<string, LiveCargoPose>, drag: EditorController['drag'] = null) {
  let gizmo: GizmoState | null = null
  const state = {
    tool: 'transform',
    space: 'global',
    trackball: false,
    mode: 'edit',
    running: true,
    sideGuardMode: false,
    selectedIds: parts.map((p) => p.id),
    selectedRigNode: null,
    scene: { version: SCENE_VERSION, parts },
  } as unknown as EditorState
  const ec = {
    readOnly: false,
    drag,
    lastFrame: null,
    liveCargo,
    view: { setGizmo: (next: GizmoState | null) => { gizmo = next } },
    gizmoVisible: () => true,
    selectedParts: () => parts,
    selectedLiveCargo: () => (parts.length === 1 && liveCargo.has(parts[0]!.id) ? parts[0]! : null),
    partGizmoCenter: (p: PartInstance) => [...p.position] as [number, number, number],
    refreshLiveCargo: () => {},
  } as unknown as EditorController
  pushGizmo(ec, state)
  return gizmo as GizmoState | null
}

describe('pushGizmo live cargo tracking', () => {
  it('tracks a single moving cargo body when idle', () => {
    const box = cargoPart('b1', [0, 1, 0])
    const gizmo = harness([box], new Map([['b1', { position: [3.2, 1.4, -0.5], rotationX: 0, rotationY: 0, rotationZ: 0 }]]))
    expect(gizmo?.center).toEqual([3.2, 1.4, -0.5])
    expect(gizmo?.trackIds).toEqual(['b1'])
  })

  it('tracks mixed selections containing live cargo by averaging live and static centres', () => {
    const box = cargoPart('b1', [0, 1, 0])
    const button = staticPart('s1', [2, 1, 0])
    const gizmo = harness([box, button], new Map([['b1', { position: [6, 1, 2], rotationX: 0, rotationY: 0, rotationZ: 0 }]]))
    expect(gizmo?.center).toEqual([4, 1, 1])
    expect(gizmo?.trackIds).toEqual(['b1', 's1'])
  })

  it('uses the transient dragged pose instead of stale liveCargo during an active drag', () => {
    const box = cargoPart('b1', [5.5, 2.0, 1.0])
    const gizmo = harness(
      [box],
      new Map([['b1', { position: [1.0, 1.0, 0.0], rotationX: 0, rotationY: 0, rotationZ: 0 }]]),
      { kind: 'gizmo', pointerId: 1, start: { version: SCENE_VERSION, parts: [box] }, ids: ['b1'], handle: 'x', moved: true },
    )
    expect(gizmo?.center).toEqual([5.5, 2.0, 1.0])
    expect(gizmo?.trackIds).toBeUndefined()
  })
})
