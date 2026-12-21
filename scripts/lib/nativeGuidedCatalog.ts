import { getPackage } from '../../src/core/parts/partRegistry'
import { resolvePartParams } from '../../src/core/parts/partScript'
import { SCENE_VERSION, type SdkPart, type SceneJSON } from '../../src/core/types'
import { projectSpec } from '../../src/sim/beltProject'
import { beltProducts } from '../../src/sim/beltCargo'
import { GROUND_FRICTION } from '../../src/sim/bodyFactory'
import { nativeScene } from '../../src/sim/nativeScene'

// Compile one origin-relative row per verified definition. The live scene
// supplies placements, tag bindings and drive parameters in Rust.
export function guidedCatalog() {
  const ids = ['oip.belt-conveyor', 'oip.roller-conveyor', 'oip.diffuse-sensor', 'oip.box-spawner', 'oip.box']
  const packages = ids.map(id => {
    const pkg = getPackage(id)
    if (!pkg) throw Error('Missing built-in ' + id)
    return pkg
  })
  const scene: SceneJSON = { version: SCENE_VERSION, parts: [], packages }
  const { packages: signatures } = nativeScene(scene)
  const recipes = packages.map((pkg, i) => {
    const params = {}
    const part: SdkPart = { type: 'part', id: 'origin', packageId: pkg.id, params, rotationY: 0, position: [0, 0, 0] }
    const spec = projectSpec({ scene: { ...scene, parts: [part] }, packages })
    const { keys, shapeRefs, rotations } = beltProducts(spec)
    const defaults = resolvePartParams(pkg.params, params)
    const feed = spec.spawners[0]
    return { ...signatures[i], defaults, spec, keys, shapeRefs, rotations,
      baseOffset: feed && feed.y - feed.hy }
  })
  return { recipes, groundFriction: GROUND_FRICTION, groundHalf: recipes[0]!.spec.groundHalf }
}
