import { describe, expect, it } from 'vitest'
import { createPart, emptyScene } from '../../core/scene/scene'
import type { IRenderView } from '../../render/api'
import { EditorStore } from '../store/store'
import { draftAtCrosshair } from './commentSession'

/** a store walking the scene, and a view whose crosshair is on `seen` */
function walking(seen: ReturnType<IRenderView['pilotSurface']>, person: ReturnType<IRenderView['pilotStanding']> = null) {
  const store = new EditorStore()
  const button = { ...createPart('group', 'stop', [2, 0, 3]), name: 'Stop' }
  const hall = createPart('building', 'hall', [0, 0, 0])
  store.loadScene({ ...emptyScene(), parts: [hall, button] })
  store.enterPilot()
  const view = {
    pilotSurface: () => seen,
    lookPose: () => ({ px: 5, py: 1.6, pz: 3, tx: 0, ty: 1.6, tz: 3 }),
    projectionMode: () => 'perspective',
    pilotStanding: () => person,
  } as unknown as IRenderView
  draftAtCrosshair(store, view)
  return store.getState()
}

describe('a comment made while walking', () => {
  it('is on the part under the crosshair, with the view on screen', () => {
    const s = walking({ point: [2, 1, 3], partId: 'stop' })
    expect(s.commentUi.draft).toMatchObject({ target: { kind: 'part', part: 'stop', name: 'Stop' }, view: { position: [5, 1.6, 3] } })
    expect(s.mode).toBe('pilot')
  })

  it('keeps the person in third person, and no person in first', () => {
    const seen = { point: [2, 1, 3] as [number, number, number], partId: 'stop' }
    const person = { position: [3, 0, 3] as [number, number, number], yaw: 1.5 }
    expect(walking(seen, person).commentUi.draft?.view.person).toEqual(person)
    expect(walking(seen).commentUi.draft?.view).not.toHaveProperty('person')
  })

  it('is on the spot itself for the building, which is not a part to follow', () => {
    expect(walking({ point: [0, 2, -9], partId: 'hall' }).commentUi.draft?.target).toEqual({ kind: 'point', at: [0, 2, -9] })
  })

  it('says so when there is nothing under the crosshair', () => {
    const s = walking(null)
    expect(s.commentUi.draft).toBeNull()
    expect(s.viewportHint?.text).toContain('Nothing to comment on')
  })
})
