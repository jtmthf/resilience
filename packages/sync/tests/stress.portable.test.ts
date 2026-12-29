import { describe, expect, it } from '@fixture/test-runner'
import { createCancellationScope } from '@resiliencejs/cancellation'
import { AsyncSignal, TaskGroup, withTaskGroup } from '../src/index.js'

const QUEUED_WAITERS = 1_000
const STORM_WAITERS = 1_000
const STORM_STRIDE = 7_919

function stormOrder(count: number): number[] {
  // The stride is coprime with every count below it, so it visits each waiter once.
  return Array.from({ length: count }, (_, step) => (step * STORM_STRIDE) % count)
}

describe('AsyncSignal regression stress', () => {
  it('wakes a large queue in arrival order and accepts waits again after reset', async () => {
    const ready = new AsyncSignal()
    const woken: number[] = []
    let remaining = QUEUED_WAITERS
    const allSettled = Promise.withResolvers<void>()
    const waits = Array.from({ length: QUEUED_WAITERS }, (_, index) =>
      ready.wait().then(() => {
        woken.push(index)
        remaining -= 1
        if (remaining === 0) allSettled.resolve()
      }),
    )
    await Promise.resolve()
    expect(woken).toEqual([])

    ready.set()
    await allSettled.promise
    await Promise.all(waits)
    expect(woken).toEqual(Array.from({ length: QUEUED_WAITERS }, (_, index) => index))
    await ready.wait()

    ready.reset()
    let resumed = false
    const later = ready.wait().then(() => {
      resumed = true
    })
    await Promise.resolve()
    expect(resumed).toBe(false)
    ready.set()
    await later
    expect(resumed).toBe(true)
    ready.close()
  })

  it('ends a seeded cancellation storm with each original reason and stays usable', async () => {
    const ready = new AsyncSignal()
    const reasons = Array.from({ length: STORM_WAITERS }, (_, index) => ({ waiter: index }))
    const interrupts: (() => void)[] = []
    const scopes: ReturnType<typeof createCancellationScope>[] = []
    const outcomes = Array.from({ length: STORM_WAITERS }, (_, index) => {
      let wait: Promise<void>
      if (index % 2 === 0) {
        const controller = new AbortController()
        wait = ready.wait({ signal: controller.signal })
        interrupts.push(() => {
          controller.abort(reasons[index])
        })
      } else {
        const scope = createCancellationScope()
        scopes.push(scope)
        wait = ready.wait({ scope })
        interrupts.push(() => {
          scope.cancel(reasons[index])
        })
      }
      return wait.then(
        () => 'fulfilled',
        (reason: unknown) => reason,
      )
    })
    await Promise.resolve()

    for (const [step, index] of stormOrder(STORM_WAITERS).entries()) {
      const interrupt = interrupts[index]
      if (interrupt === undefined) throw new Error('Expected an interruption for every waiter')
      interrupt()
      if ((step & 63) === 63) await Promise.resolve()
    }

    const results = await Promise.all(outcomes)
    expect(results).toHaveLength(STORM_WAITERS)
    expect(results.map((reason, index) => reason === reasons[index])).toEqual(
      Array.from({ length: STORM_WAITERS }, () => true),
    )
    for (const scope of scopes) scope.dispose()
    ready.set()
    await ready.wait()
    ready.close()
  })
})

describe('TaskGroup regression stress', () => {
  it('drains many nested groups after a failure, even when children settle late', async () => {
    const failure = new Error('failed')
    const cleanup = new Error('cleanup failed')
    const release = Promise.withResolvers<void>()
    const group = new TaskGroup()
    let running = 0
    let cancelled = 0
    const nest = (index: number) =>
      group.spawn(({ signal }) =>
        withTaskGroup(
          (nested) => {
            for (let child = 0; child < 10; child++) {
              void nested.spawn(async (context) => {
                context.signal.addEventListener('abort', () => cancelled++, { once: true })
                running++
                await release.promise
                running--
                if (index === 40 && child === 5) throw cleanup
              })
            }
          },
          { signal },
        ),
      )
    const groups = Array.from({ length: 100 }, (_, index) => nest(index))
    const outcomes = Promise.allSettled(groups)
    void group.spawn(() => Promise.reject(failure))

    let joined = false
    const join = group.join().catch((reason: unknown) => {
      joined = true
      return reason
    })
    await new Promise((resolve) => {
      setTimeout(resolve)
    })
    expect([running, cancelled, joined]).toEqual([1_000, 1_000, false])

    release.resolve()
    const reason = await join
    expect(running).toBe(0)
    expect(reason).toBeInstanceOf(AggregateError)
    expect(reason).toMatchObject({ errors: [cleanup, failure] })
    expect(await outcomes).toEqual(
      groups.map((_, index) => ({
        status: 'rejected',
        reason: index === 40 ? cleanup : failure,
      })),
    )
  })
})
