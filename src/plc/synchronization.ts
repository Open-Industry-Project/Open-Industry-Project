// Scans run to completion. A blocking wait would prevent the owner from running.
import { FAULT, StFault } from './faults'
import type { SourcePos } from './types'

export const SYNC_OPERATIONS = ['MUTEX_LOCK', 'MUTEX_TRYLOCK', 'MUTEX_UNLOCK', 'SEMA_ACQUIRE', 'SEMA_TRY_ACQUIRE', 'SEMA_RELEASE'] as const
export type SyncOperation = (typeof SYNC_OPERATIONS)[number]

const operations = new Map<string, SyncOperation>(SYNC_OPERATIONS.map(op => [op, op]))

export function syncOperation(name: string): SyncOperation | undefined {
  return operations.get(name)
}

/** The task is one-based. An owner of zero means that the lock is free.
 *  A negative result leaves the lock untouched and reports a failed try. */
export function mutexCount(op: SyncOperation, owner: number, count: number, task: number, pos: SourcePos): number {
  if (op === 'MUTEX_UNLOCK') {
    if (owner !== task || !count) throw new StFault(FAULT.SYNC, 'Only the owning task can unlock a mutex.', pos)
    return count - 1
  }
  if (owner && owner !== task) {
    if (op === 'MUTEX_TRYLOCK') return -1
    throw new StFault(FAULT.SYNC, 'Another task owns this mutex. Use TRYLOCK to test for contention.', pos)
  }
  if (count === 0xffffffff) throw new StFault(FAULT.SYNC, 'Mutex lock count overflow.', pos)
  return count + 1
}

/** The legacy block pins and the methods share a single permit. */
export function semaphoreBusy(op: SyncOperation, busy: boolean, pos: SourcePos): boolean | undefined {
  if (op === 'SEMA_RELEASE') return false
  if (!busy) return true
  if (op === 'SEMA_TRY_ACQUIRE') return undefined
  throw new StFault(FAULT.SYNC, 'This semaphore is busy. Use TRY_ACQUIRE to test for contention.', pos)
}
