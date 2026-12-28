import { createCancellationScope } from '@resiliencejs/cancellation'
import { createSeededRandom } from '@resiliencejs/schedule/testing'
import { AsyncSignal, type WaitOptions } from '@resiliencejs/sync'
import { describeValue } from '../describe.ts'
import type { Workload } from '../harness.ts'
import { createRetentionProbe } from '../retention.ts'
import { shuffledIndexes } from '../shuffle.ts'
import type { FailureTrace } from '../trace.ts'
import { verifyRetained, verifySignalUsable } from '../verify.ts'

const MINIMUM = 100_000

interface InterruptionSource {
  readonly kind: 'signal' | 'scope'
  readonly waitOptions: WaitOptions
  interrupt(reason: number): void
  applied(): boolean
  dispose(): void
}

function createSignalSource(): InterruptionSource {
  const controller = new AbortController()
  return {
    kind: 'signal',
    waitOptions: { signal: controller.signal },
    interrupt(reason: number): void {
      controller.abort(reason)
    },
    applied(): boolean {
      return controller.signal.aborted
    },
    dispose(): void {},
  }
}

function createScopeSource(): InterruptionSource {
  const scope = createCancellationScope()
  return {
    kind: 'scope',
    waitOptions: { scope },
    interrupt(reason: number): void {
      scope.cancel(reason)
    },
    applied(): boolean {
      return scope.cancellation !== undefined
    },
    dispose(): void {
      scope.dispose()
    },
  }
}

async function run({
  seed,
  trace,
}: {
  readonly seed: bigint
  readonly trace: FailureTrace
}): Promise<{ readonly operations: number; readonly retained: number }> {
  const ready = new AsyncSignal()
  const probe = createRetentionProbe()
  const random = createSeededRandom(seed)
  const kinds = new Uint8Array(MINIMUM)
  for (let index = 0; index < MINIMUM; index += 1) {
    kinds[index] = random.next() < 0.5 ? 0 : 1
  }
  const order = shuffledIndexes(MINIMUM, random)
  const sources: InterruptionSource[] = []
  const settled = Promise.withResolvers<void>()
  let remaining = MINIMUM
  let interrupted = 0
  let fulfilled = 0
  let wrongReasons = 0
  let firstMismatch: string | undefined
  const complete = (): void => {
    remaining -= 1
    if (remaining === 0) settled.resolve()
  }
  try {
    trace.record('queue', { waiters: MINIMUM })
    for (let index = 0; index < MINIMUM; index += 1) {
      const kind = kinds[index]
      const source = kind === 0 ? createSignalSource() : createScopeSource()
      sources.push(source)
      const wait = ready.wait(source.waitOptions)
      probe.track(wait)
      void wait.then(
        () => {
          fulfilled += 1
          firstMismatch ??= `waiter ${index} fulfilled instead of being interrupted`
          complete()
        },
        (reason: unknown) => {
          if (reason === index) interrupted += 1
          else {
            wrongReasons += 1
            firstMismatch ??= `waiter ${index} rejected with ${describeValue(reason)}`
          }
          complete()
        },
      )
    }
    await Promise.resolve()
    if (remaining !== MINIMUM) throw new Error('A wait ended before the storm began')
    trace.record('storm', { waiters: MINIMUM })
    for (let position = 0; position < order.length; position += 1) {
      const index = order[position]
      if (index === undefined) throw new Error('Missing waiter index in the storm order')
      const source = sources[index]
      if (source === undefined) throw new Error(`Missing interruption source for waiter ${index}`)
      trace.record('interrupt', { position, waiter: index, source: source.kind })
      source.interrupt(index)
      if ((position & 1023) === 1023) await Promise.resolve()
    }
    await Promise.resolve()
    trace.record('waiting', { remaining, interrupted, fulfilled, wrongReasons })
    await settled.promise
    if (fulfilled !== 0 || interrupted !== MINIMUM || wrongReasons !== 0) {
      const detail = firstMismatch === undefined ? '' : ` (first: ${firstMismatch})`
      throw new Error(
        `Expected ${MINIMUM} interrupted waits, received ${interrupted} interrupted, ${fulfilled} fulfilled and ${wrongReasons} with unexpected reasons${detail}`,
      )
    }
    trace.record('quiescent', { interrupted, fulfilled })
    const retained = await verifyRetained({ probe, trace })
    let confirmed = 0
    for (const source of sources) {
      if (source.applied()) confirmed += 1
    }
    if (order.length !== MINIMUM || sources.length !== MINIMUM || confirmed !== MINIMUM) {
      throw new Error(
        `Expected ${MINIMUM} interrupted sources to remain applied, confirmed ${confirmed}`,
      )
    }
    await verifySignalUsable({ ready, trace })
    return { operations: MINIMUM, retained }
  } finally {
    ready.close()
    for (const source of sources) source.dispose()
  }
}

export const cancellationStorm: Workload = {
  name: 'cancellation-storm',
  description: 'Interrupt 100,000 queued waits in one seeded cancellation storm',
  minimum: MINIMUM,
  seed: 161n,
  run,
}
