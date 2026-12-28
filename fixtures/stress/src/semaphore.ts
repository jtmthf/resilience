import type { RandomSource } from '@resiliencejs/schedule'
import { Semaphore, type Permit, type SemaphoreOptions } from '@resiliencejs/sync'
import type { FailureTrace } from './trace.ts'

export interface SemaphoreWorkloadOptions {
  /** The operations to run, which is also the least that the workload accepts. */
  readonly size: number
  /** Lets a test supply a semaphore with a known defect. */
  readonly create?: (capacity: number, options?: SemaphoreOptions) => Semaphore
}

export function createSemaphore(capacity: number, options?: SemaphoreOptions): Semaphore {
  return new Semaphore(capacity, options)
}

/** Yields to the event loop, so that the watchdog can run and collected objects can go. */
export function nextTurn(): Promise<void> {
  return new Promise<void>((resolve) => {
    setImmediate(resolve)
  })
}

export interface ExpectedState {
  readonly capacity: number
  readonly inUse: number
  readonly pending: number
}

/** Compares every public count with the state that the workload tracked separately. */
export function verifyState(semaphore: Semaphore, expected: ExpectedState): void {
  const { capacity, available, inUse, pending } = semaphore
  const free = Math.max(0, expected.capacity - expected.inUse)
  if (
    capacity !== expected.capacity ||
    inUse !== expected.inUse ||
    pending !== expected.pending ||
    available !== free
  ) {
    throw new Error(
      `Expected capacity=${expected.capacity} inUse=${expected.inUse} pending=${expected.pending} available=${free}, received capacity=${capacity} inUse=${inUse} pending=${pending} available=${available}`,
    )
  }
}

/** Returns a permit, which must succeed exactly once. */
export function releaseOnce(permit: Permit): void {
  if (!permit.release()) throw new Error('A permit was released before its owner released it')
  if (permit.release()) throw new Error('A permit was released twice')
}

/** Takes the whole capacity, queues behind it and hands it over, which fails if any was lost. */
export async function verifySemaphoreUsable({
  semaphore,
  trace,
}: {
  readonly semaphore: Semaphore
  readonly trace: FailureTrace
}): Promise<void> {
  const { capacity } = semaphore
  verifyState(semaphore, { capacity, inUse: 0, pending: 0 })
  const owner = semaphore.tryAcquire({ weight: capacity })
  if (owner === undefined) throw new Error('A drained semaphore refused its whole capacity')
  const next = semaphore.acquire({ weight: capacity })
  verifyState(semaphore, { capacity, inUse: capacity, pending: 1 })
  trace.record('progress-wait', { weight: capacity })
  releaseOnce(owner)
  releaseOnce(await next)
  verifyState(semaphore, { capacity, inUse: 0, pending: 0 })
  trace.record('progress', { weight: capacity })
}

/** A seeded integer from `min` to `max`, both included. */
export function randomInteger(
  random: RandomSource,
  { min, max }: { readonly min: number; readonly max: number },
): number {
  return min + Math.floor(random.next() * (max - min + 1))
}
