import { hostCopy } from '../hostCopy'
import type { ParamValue } from '../parts/partApi'

type Params = Record<string, ParamValue>

/** Track reads during mesh emission and material setup only. The host keeps
 * using the latest plain parameters for animation outside that pass. */
export class GeometryInputs {
  private key?: string
  private previous?: Params
  private reads = new Set<string>()
  private all?: string

  reusable(params: Params, key = ''): boolean {
    return key === this.key && !!this.previous && this.matches(this.previous, params)
  }

  changed(params: Params, key = ''): Params | undefined {
    if (this.reusable(params, key)) return
    this.key = key
    this.previous = params
    this.all = undefined
    const reads = this.reads = new Set<string>()
    // The script may retain its parameter copy. Its proxy must never reach
    // another emission's dependencies or a live render object.
    return new Proxy(hostCopy(params), {
      get(target, name, receiver) {
        if (typeof name === 'string') reads.add(name)
        return Reflect.get(target, name, receiver)
      },
      has(target, name) {
        if (typeof name === 'string') reads.add(name)
        return Reflect.has(target, name)
      },
      getOwnPropertyDescriptor(target, name) {
        if (typeof name === 'string') reads.add(name)
        return Reflect.getOwnPropertyDescriptor(target, name)
      },
      ownKeys(target) {
        reads.add('')
        return Reflect.ownKeys(target)
      },
    })
  }

  private matches(previous: Params, params: Params): boolean {
    if (this.reads.has('')) return (this.all ??= JSON.stringify(previous)) === JSON.stringify(params)
    for (const name of this.reads) {
      const a = previous[name], b = params[name]
      if (Object.is(a, b)) continue
      if (!Array.isArray(a) || !Array.isArray(b) || JSON.stringify(a) !== JSON.stringify(b)) return false
    }
    return true
  }
}
