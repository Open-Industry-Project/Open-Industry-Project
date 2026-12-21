import type { Vec3 } from '../../core/rig/rigPose'
import type { Projection } from './projection'
import {
  rustCircleSegments,
  rustInkArrow,
  rustInkBegin,
  rustInkCircle,
  rustInkDisc,
  rustInkLine,
  rustInkQuad,
  rustInkSegment,
  rustInkTriangle,
  rustInkWords,
} from './sceneMeshKernel'

export type Point = { x: number; y: number }
export const axisColors = [0xe06666, 0x66bb6a, 0x5599e0] as const
export const axes: readonly [Vec3, Vec3, Vec3] = [[1, 0, 0], [0, 1, 0], [0, 0, 1]]

// Overlays draw after AgX. These are the display colours at full tint and
// at the edge of the handle texture (15% linear intensity).
export const handleColors = {
  size: { fill: 0xdb975f, rim: 0x823f0d },
  hover: { fill: 0xd4bb74, rim: 0x816519 },
  joint: { fill: 0xc4c3d1, rim: 0x706e80 },
  tool: { fill: 0x8dc9ca, rim: 0x287576 },
}

export function handleDot(ink: Ink, at: Point, diameter: number, kind: keyof typeof handleColors, opacity = 1) {
  const { fill, rim } = handleColors[kind]
  ink.disc(at, diameter / 2, rgba(fill, opacity), { rim: rgba(rim, opacity) })
}

export function rgba(color: number, alpha = 1): number {
  return ((color >> 16) & 255) | (color & 0xff00) | ((color & 255) << 16) | (Math.round(255 * alpha) << 24)
}

export function distance(p: Point, a: Point, b: Point): number {
  const dx = b.x - a.x, dy = b.y - a.y
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy || 1)))
  return Math.hypot(p.x - a.x - dx * t, p.y - a.y - dy * t)
}

/** Screen primitives for the renderer's transient triangle stream, backed by Rust `oip-scene-mesh`. */
export class Ink {
  begin(camera: Projection) {
    const { left, top, width, height } = camera.rect
    rustInkBegin(left, top, width, height)
  }

  get vertices(): Uint32Array {
    return rustInkWords()
  }

  triangle(a: Point, b: Point, c: Point, color: number) {
    rustInkTriangle(a.x, a.y, b.x, b.y, c.x, c.y, color)
  }

  quad(a: Point, b: Point, c: Point, d: Point, color: number, farColor = color) {
    rustInkQuad(a.x, a.y, b.x, b.y, c.x, c.y, d.x, d.y, color, farColor)
  }

  line(a: Point, b: Point, width: number, color: number) {
    rustInkLine(a.x, a.y, b.x, b.y, width, color)
  }

  arrow(a: Point, tip: Point, base: Point, width: number, headRadius: number, facing: number, color: number) {
    rustInkArrow(a.x, a.y, tip.x, tip.y, base.x, base.y, width, headRadius, facing, color)
  }

  disc(center: Point, radius: number, color: number, style?: { rim: number } | { stroke: number }) {
    const styleKind = !style ? 0 : 'rim' in style ? 1 : 2
    const rim = style && 'rim' in style ? style.rim : 0
    const stroke = style && 'stroke' in style ? style.stroke : 0
    rustInkDisc(center.x, center.y, radius, color, styleKind, rim, stroke)
  }

  segment(camera: Projection, a: Vec3, b: Vec3, width: number, color: number) {
    rustInkSegment(camera, a, b, width, color)
  }

  circle(camera: Projection, center: Vec3, axis: Vec3, radius: number, near: boolean, width: number, color: number) {
    rustInkCircle(camera, center, axis, radius, near, width, color)
  }
}

export function circle(camera: Projection, center: Vec3, axis: Vec3, radius: number, near: boolean, segment: (a: Point, b: Point) => void) {
  const segs = rustCircleSegments(camera, center, axis, radius, near)
  for (let i = 0; i < segs.length; i += 4) {
    segment({ x: segs[i]!, y: segs[i + 1]! }, { x: segs[i + 2]!, y: segs[i + 3]! })
  }
}
