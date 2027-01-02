import { expect, it } from '@fixture/test-runner'
import { Gate, Queue } from '../src/index.js'
import { lateScope } from './late-clock.js'
import { permitOf } from './permit-of.js'

const CALLERS = 1_000
/** Coprime with the number of callers, so it visits each once. */
const STRIDE = 7_919

it.each([0, 10])(
  'gives every value one owner in a storm of interruptions, with room for %s',
  async (capacity) => {
    const owners = Array.from({ length: CALLERS }, (): string[] => [])
    /** In the order in which the calls began, because one can run another. */
    const delivered: (number | undefined)[] = []
    const queue = new Queue<number>({
      capacity: { count: capacity },
      waiters: { producers: CALLERS },
      onDiscard: (value) => owners[value]?.push('discarded'),
    })
    const receive = () => {
      const call = delivered.push(undefined) - 1
      const result = queue.tryDequeue()
      if (result.kind !== 'item') return
      delivered[call] = result.value
      owners[result.value]?.push('consumer')
    }
    const producers = Array.from({ length: CALLERS }, (_, value) => {
      const controller = new AbortController()
      const { scope, expire } = lateScope()
      // Some interruptions take a value themselves, while the queue looks for the next producer.
      if (value % 10 === 0) scope.signal.addEventListener('abort', receive)
      const settled = queue
        .enqueue(value, { signal: controller.signal, scope })
        .catch(() => owners[value]?.push('producer'))
      return { settled, interrupt: value % 2 === 0 ? expire : () => controller.abort() }
    })
    for (let step = 0; step < CALLERS; step++) {
      const value = (step * STRIDE) % CALLERS
      if (step % 3 === 0) producers[value]?.interrupt()
      // A consumer that gives up at once must not take a value that it did not receive.
      const controller = new AbortController()
      if (step % 5 === 0) {
        void queue.dequeue({ signal: controller.signal }).then(
          ({ value: received }) => owners[received]?.push('consumer'),
          () => {},
        )
        controller.abort()
      }
      if (step % 4 === 0) receive()
    }
    const { buffered } = queue.snapshot()
    expect(buffered).toBe(capacity)
    queue.dispose()
    await Promise.all(producers.map(({ settled }) => settled))
    expect(owners.filter((each) => each.length !== 1)).toEqual([])
    expect(owners.filter(([owner]) => owner === 'discarded').length).toBe(capacity)
    const values = delivered.filter((value) => value !== undefined)
    expect(values.length).toBeGreaterThanOrEqual(CALLERS / 4)
    expect(values).toEqual(values.toSorted((left, right) => left - right))
    expect(queue.snapshot()).toMatchObject({ buffered: 0, waitingProducers: 0 })
  },
)

it('conserves the capacity of a gate in a storm of interruptions, releases and expired waits', async () => {
  const concurrency = 8
  const gate = new Gate({ concurrency, maxWaiting: { count: CALLERS / 2 } })
  const blocker = permitOf(gate.tryAcquire({ weight: concurrency }))
  let active = 0
  let most = 0
  const count = { admitted: 0, 'queue-full': 0, interrupted: 0 }
  const callers = Array.from({ length: CALLERS }, async (_, index) => {
    const weight = (index % concurrency) + 1
    const controller = new AbortController()
    const { scope, expire } = lateScope()
    // Some interruptions use the gate themselves, while it looks for the next request.
    if (index % 10 === 0) {
      scope.signal.addEventListener('abort', () => {
        const result = gate.tryAcquire()
        if (result.kind === 'admitted') result.permit.release()
      })
    }
    const interrupt = index % 2 === 0 ? expire : () => controller.abort()
    if (index % 3 === 0) queueMicrotask(interrupt)
    try {
      const result = await gate.acquire({ weight, scope, signal: controller.signal })
      if (result.kind === 'rejected') {
        expect(result.reason.kind).toBe('queue-full')
        count['queue-full']++
        return
      }
      count.admitted++
      active += weight
      most = Math.max(most, active)
      for (let turn = 0; turn < index % 5; turn++) {
        await Promise.resolve()
        if (index % 7 === 0) interrupt()
      }
      active -= weight
      result.permit.release()
    } catch {
      count.interrupted++
    }
  })
  await Promise.resolve()
  blocker.release()
  await Promise.all(callers)
  expect(most).toBeGreaterThan(0)
  expect(most).toBeLessThanOrEqual(concurrency)
  expect(count.admitted).toBeGreaterThan(0)
  expect(count.interrupted).toBeGreaterThan(0)
  expect(count.admitted + count['queue-full'] + count.interrupted).toBe(CALLERS)
  expect(gate.snapshot()).toMatchObject({ active: 0, available: concurrency, waiting: 0 })
})
