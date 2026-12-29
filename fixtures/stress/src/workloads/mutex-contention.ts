import { Mutex } from '@resiliencejs/sync'
import type { Workload } from '../harness.ts'
import { lockContention, type LockWorkloadOptions } from '../lock-contention.ts'

export function mutexContention({
  size,
  create = (): Mutex => new Mutex(),
}: LockWorkloadOptions<Mutex>): Workload {
  return lockContention({
    name: 'mutex-contention',
    description: 'Update one account under a mutex that callers never stop waiting for',
    size,
    create: () => {
      const mutex = create()
      return {
        acquire: (_mode, options) => mutex.acquire(options),
        tryAcquire: () => mutex.tryAcquire(),
      }
    },
    reads: 0,
    coverage: ['writes', 'reservationsInterrupted'],
  })
}
