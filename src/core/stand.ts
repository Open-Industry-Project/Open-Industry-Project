import { FLOOR_SURFACE_Y } from './types'

/**
 * The stand (a `rest: 'surfaceBelow'` param) that takes a deck at height `y` down to the floor. Undefined at or
 * below the floor. A missing stand reads as this wherever a part is loaded, because the param's declared default
 * suits only one height: at any other the legs would end above or below the floor.
 */
export function standToFloor(y: unknown): number | undefined {
  const h = typeof y === 'number' && Number.isFinite(y) ? y - FLOOR_SURFACE_Y : 0
  return h > 0 ? h : undefined
}
