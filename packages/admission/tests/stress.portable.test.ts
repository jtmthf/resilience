import { expect, it } from '@fixture/test-runner'
import { Queue } from '../src/index.js'
import { lateScope } from './late-clock.js'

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
