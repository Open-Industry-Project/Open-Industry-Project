// Read a URDF/SRDF robot description via Rust (engine/model-import/src/urdf.rs).
// UrdfError and srdfHome stay pure TS so callers importing only error classes keep modelImport tree-shaken.

import { rustParseSrdf, rustParseUrdf, rustParseUrdfRoot, rustResolveMeshPath, rustRpyToQuat } from './geometry/modelImportKernel'
import type { XmlNode } from './xml'

export type UrdfVec3 = [number, number, number]

/** A frame relative to another: translate by `xyz`, then rotate by `rpy` (roll X, pitch Y, yaw Z about fixed axes). */
export interface UrdfPose {
  xyz: UrdfVec3
  rpy: UrdfVec3
}

export type UrdfGeometry =
  /** `filename` as written: `package://<package>/<path>`, `file://<path>` or a path relative to the URDF file */
  | { kind: 'mesh'; filename: string; scale: UrdfVec3 }
  | { kind: 'box'; size: UrdfVec3 }
  /** a cylinder along its local Z */
  | { kind: 'cylinder'; radius: number; length: number }
  | { kind: 'sphere'; radius: number }

export interface UrdfVisual {
  origin: UrdfPose
  geometry: UrdfGeometry
  /** the colour URDF gives the visual, its named material resolved; absent when it names none */
  rgba?: [number, number, number, number]
}

/** A link's collision geometry: what it is solid as, apart from how it looks. */
export interface UrdfCollision {
  origin: UrdfPose
  geometry: UrdfGeometry
}

export interface UrdfLink {
  name: string
  visuals: UrdfVisual[]
  collisions: UrdfCollision[]
}

export type UrdfJointType = 'revolute' | 'continuous' | 'prismatic' | 'fixed' | 'floating' | 'planar'

export interface UrdfJoint {
  name: string
  type: UrdfJointType
  parent: string
  child: string
  /** the child link's frame in the parent link's frame, at joint value 0 */
  origin: UrdfPose
  /** in the child link's frame; URDF's default is +X */
  axis: UrdfVec3
  /** radians for a revolute joint, metres for a prismatic one; absent when the file gives no `<limit>` */
  limit?: { lower: number; upper: number; velocity?: number }
  /** this joint follows another: value = joint's value × multiplier + offset */
  mimic?: { joint: string; multiplier: number; offset: number }
}

export interface UrdfRobot {
  name: string
  links: UrdfLink[]
  joints: UrdfJoint[]
}

/** Why a file could not be read. `xacro` is a macro file, which core/xacro.ts expands first. */
export class UrdfError extends Error {
  constructor(
    readonly code: 'not-urdf' | 'xacro' | 'no-links',
    message: string,
  ) {
    super(message)
  }
}

/** Parse a URDF document. Throws {@link UrdfError} for a file that is not plain URDF. */
export function parseUrdf(text: string): UrdfRobot {
  const res = rustParseUrdf(text)
  if (!res.ok) throw new UrdfError(res.code, res.message)
  return res.robot as UrdfRobot
}

/** Read a URDF document already parsed: a plain file's root, or a xacro description expanded (core/xacro.ts). */
export function parseUrdfRoot(root: XmlNode): UrdfRobot {
  const res = rustParseUrdfRoot(root)
  if (!res.ok) throw new UrdfError(res.code, res.message)
  return res.robot as UrdfRobot
}

/** A named pose of an SRDF file: `<group_state>`'s joint values, radians or metres by URDF joint name. */
export interface SrdfPose {
  name: string
  group: string
  joints: Record<string, number>
}

/** The robot name and the named poses of an SRDF document; null when it is not one (no `<robot>` root). */
export function parseSrdf(text: string): { robot: string; poses: SrdfPose[] } | null {
  return rustParseSrdf(text) as { robot: string; poses: SrdfPose[] } | null
}

const SRDF_HOME_NAMES = ['home', 'ready']

/** The pose an SRDF names home (else ready) that gives a value to every joint in `joints`; null when none does. */
export function srdfHome(poses: readonly SrdfPose[], joints: readonly string[]): SrdfPose | null {
  for (const want of SRDF_HOME_NAMES) {
    const p = poses.find((s) => s.name.toLowerCase() === want && joints.every((j) => s.joints[j] !== undefined))
    if (p) return p
  }
  return null
}

/** The quaternion (x, y, z, w) of URDF's roll-pitch-yaw: Rz(yaw) · Ry(pitch) · Rx(roll). */
export function rpyToQuat([r, p, y]: UrdfVec3): [number, number, number, number] {
  return rustRpyToQuat(r, p, y)
}

/** Resolve a mesh `filename` among `paths` relative to `urdfPath`. Null when no file matches. */
export function resolveMeshPath(filename: string, urdfPath: string, paths: readonly string[]): string | null {
  return rustResolveMeshPath(filename, urdfPath, paths)
}
