import type { PartPattern } from '../../core/parts/partPackage'
import { rustPatternPixels } from './sceneMeshKernel'

// A package material's pattern (PartMaterial.pattern): a two-colour texture the host paints from the spec, so a
// part gets hazard stripes or a checker with no image file. One texture is one repeat of the pattern, tiling
// seamlessly, which is what both the mesh-UV path and the triplanar path sample.
//
// Pattern pixels store linear colour bytes for both UV and triplanar sampling.

/** texels per repeat: crisp at a hand's length on a 25 cm stripe pair, 256 KB a pattern */
export const SIZE = 256
/** which colour (0 or 1) the pattern has at tile coordinates (s, t), each 0..1 across one repeat */
export function patternColourAt(p: PartPattern, s: number, t: number): 0 | 1 {
  if (p.kind === 'checker') return ((Math.floor(s * 2) + Math.floor(t * 2)) & 1) as 0 | 1
  const angle = p.angle ?? 0
  const raw = angle === 0 ? t : angle === 90 ? s : angle === 45 ? s - t : s + t
  const phase = raw - Math.floor(raw)
  return phase < (p.ratio ?? 0.5) ? 0 : 1
}

/** one repeat of the pattern as SIZE x SIZE RGBA bytes, linear colour */
export function patternPixels(p: PartPattern, size = SIZE): Uint8Array {
  return rustPatternPixels(p.kind, p.angle ?? 0, p.ratio ?? 0.5, p.colors[0], p.colors[1], size)
}

/** a stable key for a pattern: the same spec in two parts is one texture */
export function patternKey(p: PartPattern): string {
  const c = (v: readonly number[]): string => v.join(',')
  return `${p.kind}|${c(p.colors[0])}|${c(p.colors[1])}|${p.ratio ?? 0.5}|${p.angle ?? 0}`
}
