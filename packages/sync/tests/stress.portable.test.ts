import { describe, expect, it } from '@fixture/test-runner'
import { createCancellationScope } from '@resiliencejs/cancellation'
import { AsyncSignal, KeyedMutex, Singleflight, TaskGroup, withTaskGroup } from '../src/index.js'

const QUEUED_WAITERS = 1_000
const STORM_WAITERS = 1_000
const SEQUENTIAL_KEYS = 10_000
const FLIGHT_CALLERS = 1_000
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

describe('keyed regression stress', () => {
  it('forgets each of many object keys while an independent one stays locked', async () => {
    const mutex = new KeyedMutex<object>()
    const held = mutex.tryAcquire({})
    let calls = 0
    const sizes = new Set<number>()
    for (let index = 0; index < SEQUENTIAL_KEYS; index++) {
      await mutex.runExclusive({}, () => {
        calls++
      })
      sizes.add(mutex.size)
    }
    expect(calls).toBe(SEQUENTIAL_KEYS)
    expect([...sizes]).toEqual([1])
    expect(held?.release()).toBe(true)
    expect(mutex.size).toBe(0)
  })

  it('forgets each of many object keys while independent work is outstanding', async () => {
    const flights = new Singleflight<object, number>()
    const gate = Promise.withResolvers<number>()
    const outstanding = flights.run({}, () => gate.promise)
    let calls = 0
    const sizes = new Set<number>()
    for (let index = 0; index < SEQUENTIAL_KEYS; index++) {
      await flights.run({}, () => calls++)
      sizes.add(flights.size)
    }
    expect(calls).toBe(SEQUENTIAL_KEYS)
    expect([...sizes]).toEqual([1])
    gate.resolve(-1)
    expect(await outstanding).toBe(-1)
    expect(flights.size).toBe(0)
  })
})

describe('Singleflight regression stress', () => {
  it('starts one replacement for a crowd that rejoins work which ignores cancellation', async () => {
    const flights = new Singleflight<string, string>()
    const calls: { readonly caller: string; readonly gate: PromiseWithResolvers<string> }[] = []
    const join = (crowd: string) =>
      Array.from({ length: FLIGHT_CALLERS }, (_, index) => {
        const controller = new AbortController()
        const work = () => {
          const gate = Promise.withResolvers<string>()
          calls.push({ caller: `${crowd} ${index}`, gate })
          return gate.promise
        }
        const outcome = flights
          .run('shared', work, { signal: controller.signal })
          .catch((reason: unknown) => reason)
        return { outcome, leave: () => controller.abort(index) }
      })

    const abandoned = join('abandoned')
    for (const index of stormOrder(FLIGHT_CALLERS)) abandoned[index]?.leave()
    expect(await Promise.all(abandoned.map(({ outcome }) => outcome))).toEqual([
      ...Array(FLIGHT_CALLERS).keys(),
    ])
    expect([flights.size, flights.pending]).toEqual([1, 0])

    const rejoined = join('rejoined')
    // The even callers leave again, including the first in line.
    for (const index of stormOrder(FLIGHT_CALLERS)) if (index % 2 === 0) rejoined[index]?.leave()
    expect([flights.size, flights.pending]).toEqual([1, FLIGHT_CALLERS / 2])
    expect(calls.map(({ caller }) => caller)).toEqual(['abandoned 0'])

    calls[0]?.gate.resolve('late')
    await calls[0]?.gate.promise
    expect(calls.map(({ caller }) => caller)).toEqual(['abandoned 0', 'rejoined 1'])
    calls[1]?.gate.resolve('fresh')
    expect(await Promise.all(rejoined.map(({ outcome }) => outcome))).toEqual(
      rejoined.map((_, index) => (index % 2 === 0 ? index : 'fresh')),
    )
    expect([flights.size, flights.pending]).toEqual([0, 0])
  })
})
