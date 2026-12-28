import { createCancellationScope, type CancellationScope } from '@resiliencejs/cancellation'
import { createSeededRandom } from '@resiliencejs/schedule/testing'
import { AsyncSignal, type WaitOptions } from '@resiliencejs/sync'
import { describeValue } from '../describe.ts'
import type { Workload } from '../harness.ts'
import { createRetentionProbe, RETAINED_LIMIT } from '../retention.ts'
import { shuffledIndexes } from '../shuffle.ts'
import type { FailureTrace } from '../trace.ts'

const MINIMUM = 100_000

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
  const sources: (AbortController | CancellationScope)[] = []
  const settled = Promise.withResolvers<void>()
  let remaining = MINIMUM
  let interrupted = 0
  let fulfilled = 0
  let mismatches = 0
  let firstMismatch: string | undefined
  const complete = (): void => {
    remaining -= 1
    if (remaining === 0) settled.resolve()
  }
  try {
    trace.record('queue', { waiters: MINIMUM })
    for (let index = 0; index < MINIMUM; index += 1) {
      const kind = kinds[index]
      let source: AbortController | CancellationScope
      let options: WaitOptions
      if (kind === 0) {
        const controller = new AbortController()
        source = controller
        options = { signal: controller.signal }
      } else {
        const scope = createCancellationScope()
        source = scope
        options = { scope }
      }
      sources.push(source)
      const wait = ready.wait(options)
      probe.track(wait)
      void wait.then(
        () => {
          fulfilled += 1
          mismatches += 1
          firstMismatch ??= `waiter ${index} fulfilled instead of being interrupted`
          complete()
        },
        (reason: unknown) => {
          if (reason === index) interrupted += 1
          else {
            mismatches += 1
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
      const sourceKind = source instanceof AbortController ? 'signal' : 'scope'
      trace.record('interrupt', { position, waiter: index, source: sourceKind })
      if (source instanceof AbortController) source.abort(index)
      else source.cancel(index)
      if ((position & 1023) === 1023) await Promise.resolve()
    }
    await settled.promise
    if (fulfilled !== 0 || interrupted !== MINIMUM || mismatches !== 0) {
      const detail = firstMismatch === undefined ? '' : ` (first: ${firstMismatch})`
      throw new Error(
        `Expected ${MINIMUM} interrupted waits, received ${interrupted} interrupted, ${fulfilled} fulfilled and ${mismatches} with unexpected reasons${detail}`,
      )
    }
    trace.record('quiescent', { interrupted, fulfilled })
    const retained = await probe.countRetained()
    let confirmed = 0
    for (const source of sources) {
      if (source instanceof AbortController) {
        if (source.signal.aborted) confirmed += 1
      } else if (source.cancellation !== undefined) confirmed += 1
    }
    if (order.length !== MINIMUM || sources.length !== MINIMUM || confirmed !== MINIMUM) {
      throw new Error(
        `Expected ${MINIMUM} interrupted sources to remain applied, confirmed ${confirmed}`,
      )
    }
    trace.record('retained', { retained, limit: RETAINED_LIMIT })
    if (retained > RETAINED_LIMIT) {
      throw new Error(
        `Retained ${retained} waiter promises after quiescence (limit ${RETAINED_LIMIT})`,
      )
    }
    ready.set()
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
    for (const source of sources) {
      if (!(source instanceof AbortController)) source.dispose()
    }
  }
}

export const cancellationStorm: Workload = {
  name: 'cancellation-storm',
  description: 'Interrupt 100,000 queued waits in one seeded cancellation storm',
  minimum: MINIMUM,
  seed: 161n,
  run,
}
