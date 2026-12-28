import { AsyncSignal } from '@resiliencejs/sync'
import { describeValue } from '../describe.ts'
import type { Workload } from '../harness.ts'
import { createRetentionProbe, RETAINED_LIMIT } from '../retention.ts'
import type { FailureTrace } from '../trace.ts'

const MINIMUM = 100_000

async function run({ trace }: { readonly trace: FailureTrace }): Promise<{
  readonly operations: number
  readonly retained: number
}> {
  const ready = new AsyncSignal()
  const probe = createRetentionProbe()
  const allSettled = Promise.withResolvers<void>()
  let remaining = MINIMUM
  let fulfilled = 0
  let rejected = 0
  let firstRejection: unknown
  const complete = (): void => {
    remaining -= 1
    if (remaining === 0) allSettled.resolve()
  }
  try {
    trace.record('queue', { waiters: MINIMUM })
    for (let index = 0; index < MINIMUM; index += 1) {
      const wait = ready.wait()
      probe.track(wait)
      void wait.then(
        () => {
          fulfilled += 1
          complete()
        },
        (reason: unknown) => {
          if (rejected === 0) firstRejection = reason
          rejected += 1
          complete()
        },
      )
    }
    await Promise.resolve()
    if (remaining !== MINIMUM) throw new Error('A wait ended before the signal was set')
    trace.record('set', { waiters: MINIMUM })
    ready.set()
    await allSettled.promise
    if (fulfilled !== MINIMUM || rejected !== 0) {
      const detail = rejected === 0 ? '' : ` (first rejection: ${describeValue(firstRejection)})`
      throw new Error(
        `Expected ${MINIMUM} fulfilled waits, received ${fulfilled} fulfilled and ${rejected} rejected${detail}`,
      )
    }
    trace.record('quiescent', { fulfilled, rejected })
    const retained = await probe.countRetained()
    trace.record('retained', { retained, limit: RETAINED_LIMIT })
    if (retained > RETAINED_LIMIT) {
      throw new Error(
        `Retained ${retained} waiter promises after quiescence (limit ${RETAINED_LIMIT})`,
      )
    }
    await ready.wait()
    ready.reset()
    const afterReset = ready.wait()
    const progress = { resumed: false }
    void afterReset.then(() => {
      progress.resumed = true
    })
    await Promise.resolve()
    if (progress.resumed) throw new Error('A wait after reset resolved before the signal was set')
    ready.set()
    await afterReset
    trace.record('progress', { resumed: true })
    return { operations: MINIMUM, retained }
  } finally {
    ready.close()
  }
}

export const signalWaiters: Workload = {
  name: 'signal-waiters',
  description: 'Queue 100,000 waits on one signal, wake them and check reclamation',
  minimum: MINIMUM,
  seed: 0n,
  run,
}
