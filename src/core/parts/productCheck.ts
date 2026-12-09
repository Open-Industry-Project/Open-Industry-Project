// Is what a product param names a cargo part this project holds?
//
// A product param (ParamSpec.product) picks the cargo part a spawner makes or a magazine holds, by package id. An id
// that is not registered, or names a part that is not cargo, makes nothing at run time and raises nothing there. So
// the value is checked where it is written (add-part, edit-part, the agent door) and where it stands (Problems,
// validate-project).

import { isCargoPackage } from './partPackage'
import { getPackage } from './partRegistry'
import type { PartInstance } from '../types'

/** Why `id` cannot be a product, or null when it can. '' is no product and is fine. */
export function productProblem(id: string): string | null {
  if (id === '') return null
  const pkg = getPackage(id)
  if (!pkg) return `"${id}" is not a part of this project. A product is the id of a cargo part the project holds (its parts/ folder, listed in project.json)`
  if (!isCargoPackage(pkg)) return `"${id}" (${pkg.name}) is not cargo. A product is a cargo part: a box, a pallet, a tote, or a part that declares \`cargo\``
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
      const why = productProblem(value)
      if (why !== null) out.push({ partId: part.id, ...(typeof part.name === 'string' && part.name !== '' ? { partName: part.name } : {}), key, product: value, why })
    }
  }
  return out
}
