import { prepareScriptCompiler } from '../../core/parts/oipBackend'
import type { PartPackage } from '../../core/parts/partPackage'
import { NO_SANDBOX, partSandboxActive } from '../../core/parts/partSandbox'
import { checkComponentSequence } from '../../sim/componentTrial'

export interface PartSequenceAsk {
  pkg: PartPackage
  packages: PartPackage[]
  sequence: unknown
}

export interface PartSequenceReply {
  backend?: 'linked' | 'general'
  failures: string[]
  omitted?: number
  hz?: number
  checkpoints?: number
  steps?: number
  checks?: number
}

// A failed check can quote a value or an entire name supplied by the author.
const brief = (message: string) => message.length > 400 ? message.slice(0, 397) + '...' : message

export async function runPartSequenceHere({ pkg, packages, sequence }: PartSequenceAsk): Promise<PartSequenceReply> {
  if (!partSandboxActive()) return { failures: [NO_SANDBOX] }
  try {
    await prepareScriptCompiler()
    const { backend, hz, checks, checkpoints, steps, failures, omitted } = await checkComponentSequence(pkg, sequence, 'summary', packages)
    return { backend, hz, checks, checkpoints, steps, failures: failures.map(brief), omitted }
  } catch (error) {
    return { failures: [brief(error instanceof Error ? error.message : String(error))] }
  }
}
