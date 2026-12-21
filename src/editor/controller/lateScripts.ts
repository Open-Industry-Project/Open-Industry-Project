// Parts that arrive before the script compiler (../controller.ts).

import { prepareScriptCompiler, scriptCompilerReady, uncachedOipScript } from '../../core/parts/oipBackend'
import type { PartPackage } from '../../core/parts/partPackage'

/**
 * Only this build's own scripts come compiled. The view keeps what it drew of a part, and a part with another script
 * draws nothing until the compiler is loaded. The parts that came too early are drawn again in one go.
 */
export class LateScripts {
  private readonly waiting = new Set<string>()

  constructor(private readonly draw: (ids: ReadonlySet<string>) => void) {}

  note(pkg: PartPackage): void {
    if (scriptCompilerReady() || !uncachedOipScript(pkg.behavior)) return
    this.waiting.add(pkg.id)
    if (this.waiting.size > 1) return
    void prepareScriptCompiler()
      .then(() => { if (this.waiting.size) this.draw(this.waiting) })
      .catch((e: unknown) => console.warn('[oip] the compiler for part scripts did not load', e))
      .finally(() => this.waiting.clear())
  }

  dispose(): void { this.waiting.clear() }
}
