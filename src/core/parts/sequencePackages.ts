import { definitionsUsedBy, packageDependencies, type PartPackage } from './partPackage'
import { getPackage } from './partRegistry'

/** Include products selected after the first checkpoint. The draft itself travels separately. */
export function sequencePackages(pkg: PartPackage, sequence: unknown): PartPackage[] {
  const products = packageDependencies(pkg)
  if (Array.isArray(sequence)) {
    for (const step of sequence) {
      if (!step?.params || typeof step.params !== 'object') continue
      for (const [key, id] of Object.entries(step.params)) {
        const spec = pkg.params[key]
        if (spec?.type === 'string' && spec.product && typeof id === 'string') products.push(id)
      }
    }
  }
  return definitionsUsedBy([], id => id === pkg.id ? undefined : getPackage(id), products)
}
