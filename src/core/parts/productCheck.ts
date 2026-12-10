// Is what a product param names a cargo part this project holds?
//
// A product param (ParamSpec.product) picks the cargo part a spawner makes or a magazine holds, by package id. An id
// that is not registered, or names a part that is not cargo, makes nothing at run time and raises nothing there. So
// the value is checked where it is written (add-part, edit-part, the agent door) and where it stands (Problems,
// validate-project).

import { isCargoPackage, type PartPackage } from './partPackage'
import { getPackage } from './partRegistry'
import type { PartInstance } from '../types'

/** Whether a part can be a product: cargo, or a unit load, which a spawner makes as the load it stacks itself. */
export function isProductPackage(pkg: PartPackage): boolean {
  return isCargoPackage(pkg) || pkg.unit !== undefined
}

/** Whether `key` is the product param of something that stores items (`holds`, a magazine link). It takes no unit load. */
export function storesItems(pkg: PartPackage, key: string): boolean {
  if (pkg.holds?.partParam === key) return true
  return pkg.geometry.kind === 'rig' && pkg.geometry.links.some((l) => l.magazine?.partParam === key)
}

/** Why `id` cannot be a product, or null when it can. '' is no product and is fine. */
export function productProblem(id: string): string | null {
  if (id === '') return null
  const pkg = getPackage(id)
  if (!pkg) return `"${id}" is not a part of this project. A product is the id of a cargo part the project holds (its parts/ folder, listed in project.json)`
  if (!isProductPackage(pkg)) return `"${id}" (${pkg.name}) is not cargo. A product is a cargo part: a box, a pallet, a tote, a part that declares \`cargo\`, or a unit load`
  return null
}

export interface ProductFinding {
  partId: string
  partName?: string
  /** the product param */
  key: string
  /** the id it names */
  product: string
  why: string
}

/** Every placed part whose product param names something that cannot be a product. */
export function productFindings(parts: readonly PartInstance[]): ProductFinding[] {
  const out: ProductFinding[] = []
  for (const part of parts) {
    if (part.type !== 'part') continue
    const pkg = getPackage(part.packageId)
    if (!pkg) continue
    for (const [key, spec] of Object.entries(pkg.params)) {
      if (spec.type !== 'string' || spec.product !== true) continue
      const value = (part.params as Record<string, unknown>)[key] ?? spec.default
      if (typeof value !== 'string') continue
      const held = getPackage(value)
      const why = held?.unit && storesItems(pkg, key) ? `"${value}" (${held.name}) is a unit load, and this part stores single items. A spawner makes a unit load` : productProblem(value)
      if (why !== null) out.push({ partId: part.id, ...(typeof part.name === 'string' && part.name !== '' ? { partName: part.name } : {}), key, product: value, why })
    }
  }
  return out
}
