import { prepareScriptCompiler } from './oipRuntime'

// Headless tools call the synchronous validator directly. In the editor and
// browser workers only a request containing OIP Script needs the compiler.
if ((import.meta as ImportMeta & { env?: { SSR?: boolean } }).env?.SSR) await prepareScriptCompiler()

export { compileScript, prepareScriptCompiler, scriptCapabilities, scriptCompilerReady, hasUncachedScripts, uncachedOipScript } from './oipRuntime'
