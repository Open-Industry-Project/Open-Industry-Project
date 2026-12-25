/** White and silver wrapping. Every paper has the same ribbon and bow, so they share this relief and gloss. */
export const CARGO_BOX_TEXTURES = {
  color: '/textures/PresentSilver.webp',
  normal: '/textures/PresentNormal.webp',
  roughness: '/textures/PresentRoughness.webp',
} as const

/** The wrappings an uncoloured box can have. */
export const PRESENT_PAPERS = [
  CARGO_BOX_TEXTURES.color, '/textures/PresentRed.webp', '/textures/PresentGreen.webp', '/textures/PresentCandy.webp',
] as const

export const POLYBAG_TEXTURES = {
  color: '/textures/Polybag.webp',
  normal: '/textures/PolybagNormal.webp',
  roughness: '/textures/PolybagRoughness.webp',
} as const

export const PALLET_TEXTURES = {
  color: '/textures/PalletWood.webp',
  normal: '/textures/PalletWoodNormal.webp',
  roughness: '/textures/PalletWoodRoughness.webp',
} as const
