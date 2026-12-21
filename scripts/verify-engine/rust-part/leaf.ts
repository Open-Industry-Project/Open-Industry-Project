// Only for the benchmark's trusted rustc object. A self-contained function needs
// its export name from the symbol table. Any relocation requires the real linker.
export function linkLeaf(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const object = new WebAssembly.Module(new Uint8Array(bytes))
  const imports = WebAssembly.Module.imports(object)
  if (imports.length > 1 || imports.some(i => i.module !== 'env' || i.name !== '__linear_memory' || i.kind !== 'memory'))
    throw Error('Unexpected Rust part imports')

  let at = 8
  const decoder = new TextDecoder('utf-8', { fatal: true })
  function read() {
    let value = 0
    for (let shift = 0; shift <= 28; shift += 7) {
      const byte = bytes[at++]
      if (byte === undefined || (shift === 28 && byte > 15)) throw Error('Invalid Wasm integer')
      value += (byte & 127) * 2 ** shift
      if (byte < 128) return value
    }
    throw Error('Invalid Wasm integer')
  }
  function name() {
    const size = read()
    at += size
    return decoder.decode(bytes.subarray(at - size, at))
  }

  const header = [...bytes.subarray(0, at)]
  const exports = [0]
  let code: Uint8Array | undefined
  while (at < bytes.length) {
    const start = at
    const id = bytes[at++]
    const size = read()
    const end = at + size
    if (id === 1 || id === 3) header.push(...bytes.subarray(start, end))
    else if (id === 10) code = bytes.subarray(start, end)
    else if (id === 0) {
      const section = name()
      if (section === 'linking') {
        // Linking metadata version 2 with just the symbol table (subsection 8).
        if (exports[0] || read() !== 2 || bytes[at++] !== 8) throw Error('Unsupported Wasm linking metadata')
        const length = read()
        if (at + length !== end) throw Error('Unexpected Wasm linking subsections')
        const count = read()
        for (let i = 0; i < count; i++) {
          const kind = bytes[at++]
          const flags = read()
          const index = read()
          if (kind !== 0 || (flags !== 0 && flags !== 4)) throw Error('Expected defined function symbols')
          const begin = at
          name()
          if (flags === 4) continue // Hidden function, e.g. the Rust panic handler.
          // Both the function index and the entire export section fit in a single LEB byte.
          if (index > 127 || exports.length + at - begin + 2 > 127) throw Error('Rust part exceeds leaf export limits')
          exports.push(...bytes.subarray(begin, at), 0, index)
          exports[0]!++
        }
        if (at !== end || !exports[0]) throw Error('Invalid Wasm symbol table')
      } else if (section !== 'producers' && section !== 'target_features') throw Error('Unsupported Wasm section ' + section)
    } else if (id !== 2) throw Error('Unsupported Wasm section ' + id)
    at = end
  }
  if (!code || !exports[0]) throw Error('Missing Rust part code or symbols')
  const module = new Uint8Array([...header, 7, exports.length, ...exports, ...code])
  // Removing the default memory import must leave every instruction valid.
  if (!WebAssembly.validate(module)) throw Error('Rust part needs a full link')
  return module
}
