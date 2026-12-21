// How an intervention (core/flow/interventions.ts) and a run's capture cutoff read in the editor: the timeline's marks,
// an event's "after" note in the Events dock, the replay strip's limit. Neutral wording: a person, an agent or a
// walkthrough may have done it.
import type { Intervention } from '../core/flow/interventions'
import { defineMessages, t } from '../core/i18n'
import type { RunLog } from '../sim/runLog'

const M = defineMessages('interventions', {
  froze: 'Froze {name}', unfroze: 'Unfroze {name}', held: 'Held {name}', unheld: 'Let go of {name}',
  moved: 'Moved {name}', grabbed: 'Picked up {name}', released: 'Put down {name}', used: 'Operated {name}',
  dispensed: 'Dispensed from {name}', forced: 'Forced {detail}', forces: 'Set forces on {detail}',
  unforced: 'Released all forces', wrote: 'Wrote {detail}', cargo: 'cargo {id}',
  stop: 'Stopped PLC {detail}', start: 'Started PLC {detail}', restart: 'Restarted PLC {detail}',
  disconnect: 'Disconnected PLC {detail}', connect: 'Connected PLC {detail}',
  repeated: '{label} ({count} times)', after: 'After: {label} at {time} s',
  until: 'Exact replay until {time} s',
  budget: 'The input log reached its storage limit, so later inputs were not captured.',
  controller: 'A compiled controller module was attached, which a replay cannot run.',
  fault: 'The run faulted.', faulted: 'The run faulted: {message}', disabled: 'Recording was turned off.',
})

/** what the intervention did, to what: `nameOf` gives a scene part's label */
export function interventionLabel(n: Intervention, nameOf: (partId: string) => string): string {
  const name = n.part !== undefined ? nameOf(n.part) : t(M.cargo, { id: n.body ?? '?' })
  const detail = n.detail ?? ''
  const label = (() => {
    switch (n.type) {
      case 'freezeBody': return t(n.on ? M.froze : M.unfroze, { name })
      case 'holdBody': return t(n.on ? M.held : M.unheld, { name })
      case 'moveBody': return t(M.moved, { name })
      case 'grabBody': return t(M.grabbed, { name })
      case 'releaseBody': return t(M.released, { name })
      case 'usePart': return t(M.used, { name })
      case 'dispense': return t(M.dispensed, { name })
      case 'forceTag': return t(M.forced, { detail })
      case 'setForces': return detail ? t(M.forces, { detail }) : t(M.unforced)
      case 'writePlcVars': return t(M.wrote, { detail })
      case 'controlMachinePlc': return n.machineAction ? t(M[n.machineAction], { detail }) : detail
    }
  })()
  return n.count && n.count > 1 ? t(M.repeated, { label, count: n.count }) : label
}

/** an event's note: the intervention on the same box or part before it */
export function afterLabel(n: Intervention, nameOf: (partId: string) => string): string {
  return t(M.after, { label: interventionLabel(n, nameOf), time: n.t.toFixed(2) })
}

/** the replay strip's limit, and why capture stopped */
export function replayCutLabel(cut: { reason: NonNullable<RunLog['cutoff']>; t: number; message?: string }): { label: string; reason: string } {
  return { label: t(M.until, { time: cut.t.toFixed(2) }), reason: cut.message ? t(M.faulted, { message: cut.message }) : t(M[cut.reason]) }
}
