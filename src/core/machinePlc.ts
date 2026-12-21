/** Reserved controller name for the project program in a distributed run. */
export const PROJECT_PLC = '$project'

/** Longest additional delay of a machine connection, in simulated milliseconds. */
export const MAX_MACHINE_DELAY_MS = 60000

// Machine signals and settings use local variable names. Links can also
// qualify the declaration by device and program instance.
const variable = /[A-Za-z_]\w*(?:\[(?:0|-?[1-9]\d*)\](?:\.[A-Za-z_]\w*)*)?/
export const MACHINE_VARIABLE = new RegExp('^' + variable.source + '$')
export const MACHINE_ENDPOINT = new RegExp(/^(?:[A-Za-z_]\w{0,31}::)?(?:[A-Za-z_]\w*\.)?/.source + variable.source + '$')

/** Operations on a running virtual PLC. */
export const MACHINE_PLC_ACTIONS = ['stop', 'start', 'restart', 'disconnect', 'connect'] as const
export type MachinePlcAction = typeof MACHINE_PLC_ACTIONS[number]

export interface MachinePlcCommand {
  type: 'controlMachinePlc'
  name: string
  action: MachinePlcAction
}
