import type { Permit, ReadWriteLock, WaitOptions } from '../src/index.js'

export type Mode = 'read' | 'write'

interface ModeOperations {
  readonly run: <T>(work: () => T, options?: WaitOptions) => Promise<Awaited<T>>
  readonly acquire: (options?: WaitOptions) => Promise<Permit>
  readonly tryAcquire: () => Permit | undefined
}

/** The operations of one mode, so that a test can cover both. */
export function modeOf(lock: ReadWriteLock, mode: Mode): ModeOperations {
  return mode === 'read'
    ? {
        run: (work, options) => lock.read(work, options),
        acquire: (options) => lock.acquireRead(options),
        tryAcquire: () => lock.tryAcquireRead(),
      }
    : {
        run: (work, options) => lock.write(work, options),
        acquire: (options) => lock.acquireWrite(options),
        tryAcquire: () => lock.tryAcquireWrite(),
      }
}
