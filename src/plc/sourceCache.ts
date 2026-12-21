import { controllerCompiler } from './controllerCompiler'

/** An early request can fail before the page's lexer loads. Re-read the same
 * text when the backend changes, including after installing the first one. */
export function cachedSourceReader<T>(read: (source: string) => T): (source: string) => T {
  const cache: { source: string; value: T }[] = []
  let owner: ReturnType<typeof controllerCompiler>
  return source => {
    const backend = controllerCompiler()
    if (backend !== owner) {
      owner = backend
      cache.length = 0
    }
    const at = cache.findIndex(entry => entry.source === source)
    if (at === 0) return cache[0]!.value
    const entry = at > 0 ? cache.splice(at, 1)[0]! : { source, value: read(source) }
    cache.unshift(entry)
    if (cache.length > 4) cache.pop()
    return entry.value
  }
}
