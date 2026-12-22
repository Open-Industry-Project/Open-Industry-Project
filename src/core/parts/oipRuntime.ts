import { isOipScript } from './oipSource'
import { convertSavedScript } from '../robot/savedRobot'
import { wasmCompiler } from './oipWasm'
import { builtInScript } from './oipBuiltins.generated'

let compiler: Awaited<ReturnType<typeof wasmCompiler>> | undefined
let preparing: Promise<void> | undefined

/** Concurrent opens share a download. A failed download can be retried on the next edit. */
export function prepareScriptCompiler(): Promise<void> {
  if (compiler) return Promise.resolve()
  return preparing ??= wasmCompiler()
    .then(backend => { compiler = backend })
    .finally(() => { preparing = undefined })
}

export function scriptCompilerReady(): boolean { return !!compiler }

export async function scriptCapabilities(): Promise<Record<string, unknown>> {
  await prepareScriptCompiler()
  return JSON.parse(compiler!.scriptCapabilities())
}

/** A package can supply source but never a cached program. A fork with even
 * one character changed must pass through the compiler again. */
export function uncachedOipScript(source: string): boolean {
  // a saved robot or bin becomes OIP Script as it loads
  return isOipScript(source) ? builtInScript(source) === undefined : convertSavedScript(source) !== null
}

export function hasUncachedScripts(packages?: readonly { behavior?: unknown }[]): boolean {
  return packages?.some(pkg => typeof pkg?.behavior === 'string' && uncachedOipScript(pkg.behavior)) ?? false
}

export function compileScript(source: string): string {
  // Headless builds always use the live compiler, including cache generation.
  if (!compiler) {
    const cached = builtInScript(source)
    if (cached !== undefined) return cached
    throw Error('OIP Script compiler is not loaded')
  }
  return compiler.compileScript(new TextEncoder().encode(source))
}
