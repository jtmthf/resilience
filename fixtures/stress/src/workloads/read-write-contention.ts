import { ReadWriteLock } from '@resiliencejs/sync'
import type { Workload } from '../harness.ts'
import { lockContention, type LockWorkloadOptions } from '../lock-contention.ts'

export function readWriteContention({
  size,
  create = (): ReadWriteLock => new ReadWriteLock(),
}: LockWorkloadOptions<ReadWriteLock>): Workload {
  return lockContention({
    name: 'read-write-contention',
    description: 'Read and update one account under a lock that callers never stop waiting for',
    size,
    create: () => {
      const lock = create()
      return {
        acquire: (mode, options) =>
          mode === 'read' ? lock.acquireRead(options) : lock.acquireWrite(options),
        tryAcquire: (mode) => (mode === 'read' ? lock.tryAcquireRead() : lock.tryAcquireWrite()),
      }
    },
    reads: 0.75,
    coverage: ['reads', 'writes', 'reservationsInterrupted', 'readersJoined'],
  })
}
