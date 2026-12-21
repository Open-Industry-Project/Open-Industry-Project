import { base64ToBytes } from './partAssets'

interface ScriptWasm {
  memory: { buffer: ArrayBuffer }
  script_buffer(size: number): number
  script_compile(): number
  script_capabilities(): number
  script_result(): number
}

declare const WebAssembly: {
  compile(bytes: Uint8Array): Promise<object>
  Instance: new (module: object) => { exports: unknown }
}

export async function wasmCompiler() {
  // Import only the bytes so the page and worker builds emit one identical asset.
  const { scriptBytes } = await import('../oipScript.generated')
  const module = await WebAssembly.compile(base64ToBytes(scriptBytes())!)
  const start = () => new WebAssembly.Instance(module).exports as ScriptWasm
  let wasm = start()
  const decoder = new TextDecoder()
  const read = (size: number) => decoder.decode(new Uint8Array(wasm.memory.buffer, wasm.script_result(), size))
  return {
    compileScript(bytes: Uint8Array) {
      try {
        const at = wasm.script_buffer(bytes.length)
        new Uint8Array(wasm.memory.buffer, at, bytes.length).set(bytes)
        return read(wasm.script_compile())
      } catch (e) {
        // A trap leaves the module unusable.
        wasm = start()
        throw e
      }
    },
    scriptCapabilities: () => read(wasm.script_capabilities()),
  }
}
