import { RepeatWrapping, SRGBColorSpace, type Texture } from 'three'
import { gateBuildingLoad, loadTextureBitmap } from '../gltf'

const textureCache = new Map<string, Texture>()

export function buildingTexture(set: string, channel: 'BaseColor' | 'Emissive' = 'BaseColor'): Texture {
  const key = channel === 'BaseColor' ? set : `${set}_${channel}`
  let tex = textureCache.get(key)
  if (!tex) {
    // register the fetch with the building-first gate so other parts wait for
    // textures too (settle fires whether the decode succeeds or fails, so a
    // missing/failed texture can't strand the gate)
    let settle!: () => void
    const done = new Promise<void>((resolve) => {
      settle = resolve
    })
    tex = loadTextureBitmap(
      `/models/building/textures/BuildingPart_${set}_${channel}.webp`,
      () => settle(),
      channel === 'Emissive' ? 'emissive' : 'albedo',
    )
    tex.colorSpace = SRGBColorSpace // flipY off is handled by loadTextureBitmap
    tex.wrapS = RepeatWrapping
    tex.wrapT = RepeatWrapping
    tex.anisotropy = 4
    textureCache.set(key, tex)
    void gateBuildingLoad(done)
  }
  return tex
}

export function floorMacroTexture(): Texture {
  let tex = textureCache.get('FloorMacro')
  if (!tex) {
    let settle!: () => void
    const done = new Promise<void>((resolve) => {
      settle = resolve
    })
    // data, not colour: left linear, and the loader's #808080 fallback samples as the neutral 0.5
    tex = loadTextureBitmap('/models/building/textures/BuildingPart_FloorMacro_BaseColor.webp', () => settle())
    tex.wrapS = RepeatWrapping
    tex.wrapT = RepeatWrapping
    textureCache.set('FloorMacro', tex)
    void gateBuildingLoad(done)
  }
  return tex
}
