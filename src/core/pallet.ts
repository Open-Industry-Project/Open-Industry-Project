// Pallet dimensions, standards, and thin wrappers over Rust geometry (engine/part-geometry/src/pallet.rs).

import {
  rustFittingSpreads,
  rustPalletCollider,
  rustPalletForkEntry,
  rustPalletPieces,
} from './geometry/partGeometryLayout'

/** footprint of the pallet a scene gets by default: 48 x 40 in [x = length, y = height, z = width] */
export const PALLET_SIZE: readonly [number, number, number] = [1.22, 0.135, 1.02]

/** The footprints a pallet part offers: the six of ISO 6780, length (x) first. `value` is what a part stores. */
export const PALLET_STANDARDS: readonly { value: string; label: string; length: number; width: number; design: PalletDesign }[] = [
  { value: '1219x1016', label: '48 x 40 in (1219 x 1016 mm)', length: PALLET_SIZE[0], width: PALLET_SIZE[2], design: 'block' },
  { value: '1200x800', label: '1200 x 800 mm', length: 1.2, width: 0.8, design: 'eur' },
  { value: '1200x1000', label: '1200 x 1000 mm', length: 1.2, width: 1.0, design: 'eur' },
  { value: '1165x1165', label: '1165 x 1165 mm', length: 1.165, width: 1.165, design: 'block' },
  { value: '1100x1100', label: '1100 x 1100 mm', length: 1.1, width: 1.1, design: 'block' },
  { value: '1067x1067', label: '1067 x 1067 mm', length: 1.067, width: 1.067, design: 'block' },
]

/** how a pallet is built: 'eur' for the footprints built to EN 13698, 'block' for the rest */
export type PalletDesign = 'block' | 'eur'

/** the construction of a pallet at `length` x `width`: its standard's, and 'block' for a footprint of no standard */
export function palletDesign(length: number, width: number): PalletDesign {
  const std = PALLET_STANDARDS.find((p) => Math.abs(p.length - length) < 0.001 && Math.abs(p.width - width) < 0.001)
  return std?.design ?? 'block'
}
export const DEFAULT_PALLET_STANDARD = PALLET_STANDARDS[0]!.value

/** the heights a pallet's Height param takes (m) */
export const PALLET_HEIGHT_RANGE: readonly [number, number] = [0.1, 0.2]

/** a pallet's height from its Height param, within PALLET_HEIGHT_RANGE; the default height for none or a bad value */
export function palletHeight(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return PALLET_SIZE[1]
  return Math.min(PALLET_HEIGHT_RANGE[1], Math.max(PALLET_HEIGHT_RANGE[0], value))
}

/** the [length, height, width] of a stored footprint value and Height param */
export function palletStandardSize(value: unknown, height?: unknown): [number, number, number] {
  const s = PALLET_STANDARDS.find((p) => p.value === value) ?? PALLET_STANDARDS[0]!
  return [s.length, palletHeight(height), s.width]
}

/** The pallet a spawn asks for: snapped to a standard footprint within 6 mm, always the default height. */
export function palletFootprint(size?: readonly [number, number, number]): [number, number, number] {
  if (!size) return [PALLET_SIZE[0], PALLET_SIZE[1], PALLET_SIZE[2]]
  const std = PALLET_STANDARDS.find((p) => Math.abs(p.length - size[0]) <= 0.006 && Math.abs(p.width - size[2]) <= 0.006)
  return std ? [std.length, PALLET_SIZE[1], std.width] : [size[0], PALLET_SIZE[1], size[2]]
}

export interface PalletPiece {
  kind: 'deck' | 'stringer' | 'block' | 'runner'
  center: readonly [number, number, number]
  half: readonly [number, number, number]
}

const HEIGHT = PALLET_SIZE[1]
const DECK_T = 0.0245
const STRINGER_T = 0.016
const BOARD_W = 0.095
const BLOCK_HALF: readonly [number, number] = [0.04, 0.0455]
const BLOCK_INSET: readonly [number, number] = [0.054, 0.05]

function lazyArray<T>(build: () => readonly T[]): readonly T[] {
  const target: T[] = []
  let ready = false
  const fill = (): T[] => {
    if (!ready) {
      target.push(...build())
      ready = true
    }
    return target
  }
  return new Proxy(target, {
    get: (_t, prop) => Reflect.get(fill(), prop),
    has: (_t, prop) => Reflect.has(fill(), prop),
    ownKeys: () => Reflect.ownKeys(fill()),
    getOwnPropertyDescriptor: (_t, prop) => Reflect.getOwnPropertyDescriptor(fill(), prop),
  })
}

/** the pallet at `length` x `width` and `height`, built as its footprint's design. */
export function palletPieces(length: number, width: number, height = HEIGHT): PalletPiece[] {
  return rustPalletPieces(length, width, height)
}

/** the default pallet's pieces (populated lazily from Rust so module import stays Wasm-free) */
export const PALLET_PIECES: readonly PalletPiece[] = lazyArray(() => palletPieces(PALLET_SIZE[0], PALLET_SIZE[2]))

export interface PalletCollider {
  deckThickness: number
  blocks: { x: number; z: number; hx: number; hz: number }[]
  runners: { along: 'x' | 'z'; at: number; halfWidth: number; thickness: number }[]
}

/** the collider of the pallet at `length` x `width` and `height` */
export function palletCollider(length: number, width: number, height = HEIGHT): PalletCollider {
  return rustPalletCollider(length, width, height)
}

/** top slab thickness, deck boards and stringers together; its underside is the fork pocket's ceiling */
export const PALLET_DECK_THICKNESS = DECK_T + STRINGER_T
/** fork-pocket opening entering the long face, measured from the pallet's UNDERSIDE */
export const PALLET_POCKET_HEIGHT = HEIGHT - PALLET_DECK_THICKNESS
/** block half-widths: [along x (length), along z (width)] */
export const PALLET_BLOCK_HALF: readonly [number, number] = BLOCK_HALF
/** the default pallet's outer block centres, per axis */
export const PALLET_BLOCK_OFFSET: readonly [number, number] = [PALLET_SIZE[0] / 2 - BLOCK_INSET[0], PALLET_SIZE[2] / 2 - BLOCK_INSET[1]]
const DEFAULT_RUNNER_X = PALLET_SIZE[0] / 2 - BOARD_W / 2
/** the default pallet's runners */
export const PALLET_RUNNERS: { along: 'x' | 'z'; at: number; halfWidth: number; thickness: number }[] = [
  { along: 'z', at: -DEFAULT_RUNNER_X, halfWidth: BOARD_W / 2, thickness: DECK_T },
  { along: 'z', at: 0, halfWidth: BOARD_W / 2, thickness: DECK_T },
  { along: 'z', at: DEFAULT_RUNNER_X, halfWidth: BOARD_W / 2, thickness: DECK_T },
]

export interface ForkSpec {
  spread: number
  bladeWidth: number
  bladeThickness: number
}

export interface FaceEntry {
  fits: boolean
  from: number
  to: number
}

/** Can a pair of forks enter this pallet, face by face? */
export function palletForkEntry(length: number, width: number, fork: ForkSpec, height = HEIGHT): { long: FaceEntry; short: FaceEntry } {
  return rustPalletForkEntry(length, width, height, fork.spread, fork.bladeWidth, fork.bladeThickness)
}

/** Blade spreads (centre to centre, m) at which a pair of forks enters this face, as one range at 5 mm steps. */
export function fittingSpreads(
  length: number,
  width: number,
  face: 'long' | 'short',
  blade: Omit<ForkSpec, 'spread'>,
): [number, number] | null {
  return rustFittingSpreads(length, width, face, blade.bladeWidth, blade.bladeThickness)
}

const mm = (m: number): string => `${Math.round(m * 1000)}`

/** Why a pair of forks cannot enter this face of this pallet; null when it can. */
export function forkEntryProblem(length: number, width: number, face: 'long' | 'short', fork: ForkSpec): string | null {
  if (palletForkEntry(length, width, fork)[face].fits) return null
  const range = fittingSpreads(length, width, face, fork)
  const pallet = `${mm(length)} x ${mm(width)} mm pallet`
  const fits = range ? `a spread of ${mm(range[0])}-${mm(range[1])} mm fits it` : 'no spread fits it'
  return `forks ${mm(fork.spread)} mm apart do not fit the ${face} face of a ${pallet}: the blades land on its blocks (${fits})`
}
