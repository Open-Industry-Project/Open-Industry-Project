import { prepareScriptCompiler, scriptCompilerReady, hasUncachedScripts, uncachedOipScript } from '../core/parts/oipBackend'
import type { MainToWorker } from './protocol'
import type { RunLog } from './runLog'

/** Most worker messages carry no source. Keep their dispatch synchronous. */
function hasScript(message: MainToWorker): boolean {
  switch (message.type) {
    case 'start': return hasUncachedScripts(message.scene.packages) ||
      !!message.nativeResume?.inputs.some(entry => hasScript(entry.input))
    case 'update': return hasUncachedScripts(message.scene.packages)
    case 'updatePatch': return hasUncachedScripts(message.packages)
    case 'reloadPackage': return uncachedOipScript(message.pkg.behavior)
    default: return false
  }
}

export function prepareMessageScripts(message: MainToWorker): Promise<void> | undefined {
  if (!scriptCompilerReady() && hasScript(message)) return prepareScriptCompiler()
}

/** A recording can introduce its first OIP Script part after the initial scene. */
export function prepareReplayScripts(log: RunLog): Promise<void> | undefined {
  if (!scriptCompilerReady() && (hasUncachedScripts(log.scene.packages) || log.inputs.some(entry => hasScript(entry.input))))
    return prepareScriptCompiler()
}
