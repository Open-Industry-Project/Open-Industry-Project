import type { PartPackage } from '../../core/parts/partPackage'
import { sequencePackages } from '../../core/parts/sequencePackages'
import type { PartSequenceAsk, PartSequenceReply } from '../project/partSequence'

/** A fresh test worker owns the placement, including its registry and device state. */
export async function checkSequence(pkg: PartPackage, sequence: unknown): Promise<PartSequenceReply> {
  const ask: PartSequenceAsk = { pkg, packages: sequencePackages(pkg, sequence), sequence }
  if (typeof Worker === 'undefined' && typeof window === 'undefined') {
    const { runPartSequenceHere } = await import('../project/partSequence')
    return runPartSequenceHere(structuredClone(ask))
  }
  let worker: Worker | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const w = new Worker(new URL('../project/projectTests.worker.ts', import.meta.url), { type: 'module', name: 'part-check' })
    worker = w
    return await new Promise<PartSequenceReply>((resolve) => {
      w.onmessage = (event: MessageEvent<PartSequenceReply>) => resolve(event.data)
      w.onerror = w.onmessageerror = () => resolve({ failures: ['The worker running the part check stopped'] })
      // Retire the worker before the desktop request times out.
      timer = setTimeout(() => resolve({ failures: ['The part check timed out'] }), 270000)
      w.postMessage(ask)
    })
  } catch {
    return { failures: ['Could not start the part check worker'] }
  } finally {
    clearTimeout(timer)
    worker?.terminate()
  }
}
