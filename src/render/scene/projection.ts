import { dot, minus, plus, times, unit } from '../../core/geometry/affine'
import type { Vec3 } from '../../core/rig/rigPose'
import type { ProjectionMode } from '../api'
import { rustLook, rustProjection, rustRayPlane, rustSunlight } from './sceneMeshKernel'

export type Pose = { px: number; py: number; pz: number; tx: number; ty: number; tz: number }
export type Ray = { origin: Vec3; direction: Vec3 }
export interface Rect { width: number; height: number; left: number; top: number }
export type ScreenPoint = { x: number; y: number; visible: boolean }

export function poseOf(eye: Vec3, target: Vec3): Pose {
  return { px: eye[0], py: eye[1], pz: eye[2], tx: target[0], ty: target[1], tz: target[2] }
}

export function rayPlane(ray: Ray, point: Vec3, normal: Vec3, allowBehind = false): Vec3 | null {
  return rustRayPlane(ray.origin, ray.direction, point, normal, allowBehind)
}

export function look(eye: Vec3, target: Vec3, vertical: Vec3 = [0, 1, 0]) {
  return rustLook(eye, target, vertical)
}

// The editor and offscreen previews use reversed depth. Only the shadow
// map assigns zero to the near plane.
export function orthographic(width: number, height: number, near: number, far: number) {
  const span = far - near
  return [2 / width, 0, 0, 0, 0, 2 / height, 0, 0, 0, 0, 1 / span, 0, 0, 0, far / span, 1]
}

/** Keep projection, pointer rays and screen coordinates in the same basis. View depth runs from 1 at the near plane to 0 at the far plane. */
export class Projection {
  readonly eye: Vec3
  readonly target: Vec3
  readonly right: Vec3
  readonly up: Vec3
  readonly forward: Vec3
  readonly matrix: Float32Array
  readonly distance: number
  readonly tan: number
  readonly ortho: boolean
  readonly near: number

  constructor(readonly pose: Pose, mode: ProjectionMode, readonly rect: Rect, fov = 50, vertical: Vec3 = [0, 1, 0], near?: number, readonly far = 2000) {
    const eye: Vec3 = this.eye = [pose.px, pose.py, pose.pz]
    const target: Vec3 = this.target = [pose.tx, pose.ty, pose.tz]
    this.ortho = mode === 'orthographic'
    const built = rustProjection(eye, target, vertical, this.ortho, rect.width, rect.height, fov, near, far)
    this.right = built.right
    this.up = built.up
    this.forward = built.forward
    this.distance = built.distance
    this.near = built.near
    this.tan = built.tan
    this.matrix = built.matrix
  }

  sight(point: Vec3): Vec3 { return this.ortho ? this.forward : unit(minus(point, this.eye)) }
  metres(px: number, p = this.target): number {
    const distance = this.ortho ? this.distance : dot(minus(p, this.eye), this.forward)
    return px * 2 * this.tan * Math.max(distance, this.near) / this.rect.height
  }

  project(p: Vec3): ScreenPoint {
    const { width, height, left, top } = this.rect
    const offset = minus(p, this.eye)
    const depth = dot(offset, this.forward)
    const scale = height / (2 * this.tan * (this.ortho ? this.distance : depth || 1e-9))
    const x = width / 2 + dot(offset, this.right) * scale
    const y = height / 2 - dot(offset, this.up) * scale
    return { x: left + x, y: top + y, visible: depth >= this.near && depth <= this.far && x >= 0 && x <= width && y >= 0 && y <= height }
  }

  ray(x: number, y: number): Ray {
    const { width, height, left, top } = this.rect
    const scale = 2 * this.tan / height
    const dx = (x - left - width / 2) * scale
    const dy = (height / 2 - y + top) * scale
    const offset = plus(times(this.right, dx), times(this.up, dy))
    return this.ortho
      ? { origin: plus(this.eye, times(offset, this.distance)), direction: this.forward }
      : { origin: this.eye, direction: unit(plus(this.forward, offset)) }
  }
}

export function sunlight(center: Vec3, radius: number) {
  return rustSunlight(center, radius)
}
