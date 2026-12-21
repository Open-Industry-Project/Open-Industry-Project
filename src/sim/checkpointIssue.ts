import type { RunInput } from './runInputs'

/** The first condition which prevents a local copy at a verified boundary. */
export interface CheckpointIssue {
  reason: 'script' | 'device' | 'plan' | 'grip' | 'parcel' | 'region' | 'pilot'
    | 'controller' | 'input' | 'layout' | 'solver' | 'recording' | 'verification'
  partId?: string
  input?: RunInput['type']
}

export type CheckpointDecline = (issue: CheckpointIssue) => void
