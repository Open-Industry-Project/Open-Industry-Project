// Both packets must use the same sample count. Moving boxes invalidate the
// WebGL shadow map and would also force a new floor reflection every frame.
export const REPLAY_QUALITY = {
  samples: 1,
  shadowSize: 1024,
  reflections: false,
  pixelRatioCap: 1.5,
  maxPixels: 1280 * 800,
} as const

/** Limit the drawing buffer independently of the CSS size of the viewer and controls. */
export function replayPixelRatio(width: number, height: number, devicePixelRatio: number) {
  const areaScale = Math.sqrt(REPLAY_QUALITY.maxPixels / (width * height))
  return Math.min(devicePixelRatio, REPLAY_QUALITY.pixelRatioCap, areaScale, 4096 / Math.max(width, height))
}
