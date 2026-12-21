import type { PartPackage } from '../parts/partPackage'
import { standOnFloor } from '../parts/partStand'
import { productProblem } from '../parts/productCheck'
import { createSdkPart } from '../scene/scene'
import type { SceneJSON, SdkPart, SdkPartParams } from '../types'

/**
 * Check `patch` against the package's declared params and return it cleaned. An unknown key, a value of the wrong
 * type, or a number outside [min, max] is refused with the reason, rather than written and discovered at Play.
 */
export function equipmentParams(pkg: PartPackage, patch: Record<string, unknown>): SdkPartParams {
  const specs = pkg.params ?? {}
  const out: SdkPartParams = {}
  for (const [key, value] of Object.entries(patch)) {
    const spec = specs[key]
    if (!Object.hasOwn(specs, key) || !spec) throw new Error(`'${pkg.id}' has no param '${key}' (it has: ${Object.keys(specs).join(', ') || 'none'})`)
    switch (spec.type) {
      case 'number': {
        if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`param '${key}' is a number`)
        if (spec.min !== undefined && value < spec.min) throw new Error(`param '${key}' must be >= ${spec.min}`)
        if (spec.max !== undefined && value > spec.max) throw new Error(`param '${key}' must be <= ${spec.max}`)
        break
      }
      case 'boolean':
        if (typeof value !== 'boolean') throw new Error(`param '${key}' is a boolean`)
        break
      case 'enum': {
        const allowed = (spec.options ?? []).map((o) => o.value)
        if (typeof value !== 'string' || !allowed.includes(value)) throw new Error(`param '${key}' must be one of: ${allowed.map((a) => JSON.stringify(a)).join(', ')}`)
        break
      }
      case 'numberList':
        if (!Array.isArray(value) || !value.every((row) => Array.isArray(row) && row.every((n) => Number.isFinite(n)))) {
          throw new Error(`param '${key}' is a list of number rows, e.g. [[1, 0]]`)
        }
        break
      default:
        // string, tag, color, partRef
        if (typeof value !== 'string') throw new Error(`param '${key}' is a string`)
        if (spec.type === 'string' && spec.product === true) {
          const why = productProblem(value)
          if (why !== null) throw new Error(`param '${key}': ${why}`)
        }
    }
    out[key] = value as SdkPartParams[string]
  }
  return out
}

/** The stand reaches the floor unless the placement supplies its own height. */
export function placeEquipment(
  scene: Pick<SceneJSON, 'units'>, pkg: PartPackage, id: string, position: SdkPart['position'],
  rotationY: number, params: Readonly<Record<string, unknown>>,
): SdkPart {
  const part = standOnFloor(createSdkPart(pkg, id, position, rotationY, { placed: true, units: scene.units }), params)
  Object.assign(part.params, params)
  return part
}
