import type { RunLog } from './runLog'

import type { MainToWorker, NativePorts } from './protocol'

// Only the first attachment belongs to the plan. A paused controller can
// be stopped and replaced before the first step.
export function initialCommands(log: RunLog): MainToWorker[] {
  const first = log.inputs.find(({ input }) => input.type === 'runProgram' || input.type === 'stopProgram')
  return first?.step === 0 && first.input.type === 'runProgram' ? [first.input] : []
}

export async function readLog(port: MessagePort, receivePorts?: (ports?: NativePorts) => void) {
  try {
    const data = await new Promise<{ log: RunLog | null; nativePorts?: NativePorts } | null>((resolve, reject) => {
      port.onmessage = e => resolve(e.data)
      port.onmessageerror = () => reject(new Error('Could not read recorded inputs'))
    })
    if (!data?.log) throw new Error('No recorded inputs. Enable recording before Play.')
    receivePorts?.(data.nativePorts)
    return data.log
  } finally {
    port.close()
  }
}
