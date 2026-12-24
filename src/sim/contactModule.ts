/// <reference types="vite/client" />
import { versionedAssetUrl } from '../core/assetVersions'

/** Direct calls into the Rust contact world. Each instance has its own
 * memory. Checkpoints and branches within it have independent world IDs. */
export interface ContactModule {
  memory: WebAssembly.Memory
  body_limit(): number
  create_world(raw: number, reserve: number): number
  reference_edges(world: number, raw: boolean): void
  reference_friction(world: number): void
  free_world(world: number): void
  fork_world(world: number): number
  restore_world(world: number, source: number): void
  scratch(world: number, length: number): number
  /** Build-time catalog preserves unrounded placements for native composition. */
  capturePlacement?(position: readonly number[], rotation: readonly number[]): void
  add_body(world: number, count: number): number
  add_parcel(world: number, points: number, faces: number): number
  add_bag(world: number): number
  hold_bag(world: number, id: number): number
  parcel_positions(world: number, count: number, stride: number): number
  parcel_mesh(world: number, id: number, n: number, op: number): number
  collision_passes(world: number): number
  add_joint(world: number, parent: number, child: number, kind: number, flags: number): number
  drive_joint(world: number, id: number, active: boolean): number
  remove_joint(world: number, id: number): number
  joint_position(world: number, id: number): number
  remove_body(world: number, id: number): number
  body_state(world: number, id: number): number
  active(world: number, id: number): number
  active_count(world: number): number
  change(world: number, id: number, op: number, value: number): number
  targets(world: number, count: number): number
  facets(world: number, count: number): number
  drive_writes(world: number): number
  floor_body(world: number, id: number): void
  deck(world: number, id: number, base: number, count: number): void
  seam(world: number, first: number, second: number): void
  step(world: number, dt: number): number
  transported(world: number): number
  track(world: number, count: number, members: number): number
  supplied_poses(world: number, count: number): number
  driven_inputs(world: number, count: number): number
  driven_bind(world: number): void
  driven_check(world: number): number
  driven_hits(world: number): number
  cargo_spawned(world: number): number
  cargo_skip(world: number, spawned: number): number
  cargo_add(world: number, hx: number, hy: number, hz: number): number
  cargo_remove(world: number, row: number, id: number): number
  cargo_plan(world: number, count: number, assembly: boolean): number
  cargo_bind(world: number, count: number): number
  cargo_split(world: number, anchor: number): number
  cargo_hold(world: number, id: number, holder: number): number
  cargo_row(world: number, id: number): number
  cargo_slots(world: number, count: number): number
  cargo_velocities(world: number, count: number, full: boolean): boolean
  cargo_radius(world: number): number
  cargo_fallen(world: number, limit: number, changed: number): number
  cargo_clear(world: number, reach: number, x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): number
  grid(world: number, revision: number, changed: number): number
  region_revision(world: number, x0: number, z0: number, x1: number, z1: number): number
  rows(world: number, x0: number, z0: number, x1: number, z1: number): number
  sensor_buffer(world: number, field: number, count: number): number
  sense(world: number, radius: number): number
  zone(world: number, refine: number): number
  sample(world: number, supplied: number): number
  poses(world: number): number
  positions(world: number): number
  rotations(world: number): number
  changed(world: number): number
  bounds(world: number, id: number): number
  touching(world: number, first: number, second: number): number
  overlaps(world: number): number
  normal_impulses(world: number, id: number): number
  contacts(world: number, id: number, gap: number, authored: boolean, support: number): number
  ray(world: number, length: number, excluded: number): number
  sweep(world: number, shape: number, length: number, exclude: number): number
}

let compiled: Promise<WebAssembly.Module> | undefined

async function compile(): Promise<WebAssembly.Module> {
  if (import.meta.env.SSR) {
    const { default: url } = await import('../../engine/contact/web/oipContact.wasm?inline&url')
    const raw = atob(url.slice(url.indexOf(',') + 1))
    const bytes = new Uint8Array(raw.length)
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i)
    return WebAssembly.compile(bytes)
  }
  const { default: url } = await import('../../engine/contact/web/oipContact.wasm?url')
  const r = await fetch(versionedAssetUrl(url))
  if (!r.ok) throw Error(`Could not load simulation physics (${r.status})`)
  return r.headers.get('content-type')?.startsWith('application/wasm')
    ? WebAssembly.compileStreaming(r)
    : WebAssembly.compile(await r.arrayBuffer())
}

export default async function initContacts(): Promise<ContactModule> {
  compiled ??= compile().catch(error => { compiled = undefined; throw error })
  return new WebAssembly.Instance(await compiled).exports as unknown as ContactModule
}
