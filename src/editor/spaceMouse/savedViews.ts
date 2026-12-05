// The 3D mouse's three saved views (its V1 V2 V3 buttons): a camera pose per slot, kept per scene under the same
// key the remembered camera uses (controller/camera.ts viewportKey). A per-browser preference, never a document edit.

import { viewportKey } from '../controller/camera'
import type { EditorStore } from '../store/store'
import type { IRenderView } from '../../render/api'

export const SAVED_VIEWS_KEY = 'oip-web/space-mouse-views'

export interface Pose {
  px: number
  py: number
  pz: number
  tx: number
  ty: number
  tz: number
}

type Saved = Record<string, Record<string, Pose>>

const POSE_FIELDS = ['px', 'py', 'pz', 'tx', 'ty', 'tz'] as const

function isPose(v: unknown): v is Pose {
  if (typeof v !== 'object' || v === null) return false
  const o = v as Record<string, unknown>
  return POSE_FIELDS.every((f) => typeof o[f] === 'number' && Number.isFinite(o[f]))
}

function readAll(): Saved {
  try {
    const raw = typeof localStorage === 'undefined' ? null : localStorage.getItem(SAVED_VIEWS_KEY)
    const v: unknown = raw ? JSON.parse(raw) : null
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Saved) : {}
  } catch {
    return {}
  }
}

/** The pose saved in a slot for a scene key, or null. */
export function savedView(key: string, slot: number): Pose | null {
  const p = readAll()[key]?.[String(slot)]
  return isPose(p) ? { px: p.px, py: p.py, pz: p.pz, tx: p.tx, ty: p.ty, tz: p.tz } : null
}

export function writeSavedView(key: string, slot: number, pose: Pose): void {
  const all = readAll()
  all[key] = { ...(all[key] ?? {}), [String(slot)]: pose }
  try {
    localStorage.setItem(SAVED_VIEWS_KEY, JSON.stringify(all))
  } catch {
    /* private mode / storage disabled */
  }
}

/** Save where the camera comes to rest into a slot of the open scene. */
export function saveViewSlot(store: EditorStore, view: IRenderView, slot: number): void {
  writeSavedView(viewportKey(store), slot, view.restingPose())
}

/** Ease the camera to a slot's saved pose. False when the slot is empty. */
export function restoreViewSlot(store: EditorStore, view: IRenderView, slot: number): boolean {
  const pose = savedView(viewportKey(store), slot)
  if (!pose) return false
  view.setCameraPose(pose)
  return true
}
