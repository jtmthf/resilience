import { AsyncSignal } from '@resiliencejs/sync'
import { describeValue } from '../describe.ts'
import type { Workload } from '../harness.ts'
import { createRetentionProbe } from '../retention.ts'
import type { FailureTrace } from '../trace.ts'
import { verifyRetained, verifySignalUsable } from '../verify.ts'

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
  let nextExpected = 0
  let orderMismatches = 0
  let firstOrderMismatch: string | undefined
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
          if (index === nextExpected) nextExpected += 1
          else {
            orderMismatches += 1
            firstOrderMismatch ??= `waiter ${index} woke while waiter ${nextExpected} was expected`
          }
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
    trace.record('waiting', { remaining })
    await allSettled.promise
    if (fulfilled !== MINIMUM || rejected !== 0 || orderMismatches !== 0) {
      const rejection = rejected === 0 ? '' : ` (first rejection: ${describeValue(firstRejection)})`
      const order = orderMismatches === 0 ? '' : ` (first order mismatch: ${firstOrderMismatch})`
      throw new Error(
        `Expected ${MINIMUM} fulfilled waits in arrival order, received ${fulfilled} fulfilled, ${rejected} rejected and ${orderMismatches} out of order${rejection}${order}`,
      )
    }
    trace.record('quiescent', { fulfilled, rejected, orderMismatches })
    const retained = await verifyRetained({ probe, trace })
    await ready.wait()
    await verifySignalUsable({ ready, trace })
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
