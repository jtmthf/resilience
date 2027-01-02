import { DeadlineExceededError } from '@resiliencejs/cancellation'
import { ClosedError } from '@resiliencejs/sync'
import { describe, expect, it } from '@fixture/test-runner'
import {
  Queue,
  QueueFullError,
  WaiterLimitError,
  type DiscardReason,
  type OverflowAction,
  type QueueEntry,
  type QueueEvent,
  type QueueOptions,
  type QueueOverflow,
} from '../src/index.js'
import { lateScope } from './late-clock.js'

const accepted = { kind: 'accepted' }
const discarded = { kind: 'discarded' }
const full = { kind: 'full' }

/** A queue of numbers that weigh what they are, with a record of what it discarded. */
function weighted(options: QueueOptions<number>) {
  const discards: [number, DiscardReason][] = []
  const queue = new Queue<number>({
    weight: (value) => value,
    onDiscard: (value, reason) => discards.push([value, reason]),
    ...options,
  })
  /** Takes every value out. */
  const drain = () => {
    const values: number[] = []
    for (let next = queue.tryDequeue(); next.kind === 'item'; next = queue.tryDequeue()) {
      values.push(next.value)
    }
    return values
  }
  return { queue, discards, drain }
}

describe('a full queue that rejects', () => {
  it('leaves the value with its producer, who never waits', async () => {
    const { queue, discards, drain } = weighted({ capacity: { count: 1 }, overflow: 'reject' })
    expect(await queue.enqueue(1)).toEqual(accepted)
    expect(queue.tryEnqueue(2)).toEqual(full)
    const refused = queue.enqueue(3)
    expect(queue.snapshot()).toMatchObject({ buffered: 1, waitingProducers: 0 })
    const error: unknown = await refused.catch((reason: unknown) => reason)
    expect(QueueFullError.is(error)).toBe(true)
    expect(error).toMatchObject({ name: 'QueueFullError', code: 'ERR_QUEUE_FULL' })
    expect(drain()).toEqual([1])
    expect(discards).toEqual([])
    expect(await queue.enqueue(4)).toEqual(accepted)
  })

  it('reports an earlier interruption, closure or impossible weight instead', async () => {
    const { queue } = weighted({ capacity: { weight: 2 }, overflow: 'reject' })
    queue.tryEnqueue(2)
    await expect(queue.enqueue(1, { signal: AbortSignal.abort('stopped') })).rejects.toBe('stopped')
    await expect(queue.enqueue(3)).rejects.toBeInstanceOf(RangeError)
    queue.close()
    await expect(queue.enqueue(1)).rejects.toBeInstanceOf(ClosedError)
  })
})

describe('a full queue that discards incoming values', () => {
  it('takes responsibility for the value and passes it to discard handling', async () => {
    const { queue, discards, drain } = weighted({
      capacity: { count: 2, weight: 5 },
      overflow: 'discard-incoming',
    })
    queue.tryEnqueue(4)
    expect(queue.tryEnqueue(2)).toEqual(discarded)
    expect(discards).toEqual([[2, 'overflow']])
    expect(await queue.enqueue(3)).toEqual(discarded)
    expect(await queue.enqueue(1)).toEqual(accepted)
    expect(discards).toEqual([
      [2, 'overflow'],
      [3, 'overflow'],
    ])
    expect(drain()).toEqual([4, 1])
  })
})

describe('a full queue that evicts its oldest values', () => {
  it('removes as many as the incoming value needs and no more', async () => {
    const { queue, discards, drain } = weighted({
      capacity: { count: 4, weight: 6 },
      overflow: 'evict-oldest',
    })
    for (const value of [1, 2, 3]) queue.tryEnqueue(value)
    expect(await queue.enqueue(3)).toEqual(accepted)
    expect(discards).toEqual([
      [1, 'overflow'],
      [2, 'overflow'],
    ])
    expect(queue.snapshot()).toMatchObject({ buffered: 2, bufferedWeight: 6 })
    expect(queue.tryEnqueue(6)).toEqual(accepted)
    expect(drain()).toEqual([6])
    expect(() => queue.tryEnqueue(7)).toThrow(RangeError)
  })

  it('commits the eviction before discard handling runs, which can use the queue', () => {
    const seen: unknown[] = []
    const queue: Queue<string> = new Queue<string>({
      capacity: { count: 2 },
      overflow: 'evict-oldest',
      onDiscard: (value) => seen.push([value, queue.snapshot().buffered, queue.tryDequeue()]),
    })
    for (const value of ['a', 'b', 'c']) queue.tryEnqueue(value)
    expect(seen).toEqual([['a', 2, { kind: 'item', value: 'b' }]])
    expect(queue.tryDequeue()).toEqual({ kind: 'item', value: 'c' })
  })
})

describe('a queue without a buffer that overflows', () => {
  it.each<['reject' | 'discard-incoming', object]>([
    ['reject', full],
    ['discard-incoming', discarded],
  ])('can %s unless a consumer waits', async (overflow, outcome) => {
    const discards: string[] = []
    const queue = new Queue<string>({
      capacity: { count: 0 },
      overflow,
      onDiscard: (value) => discards.push(value),
    })
    expect(queue.tryEnqueue('early')).toEqual(outcome)
    const waiting = queue.dequeue()
    expect(await queue.enqueue('a')).toEqual(accepted)
    expect(await waiting).toEqual({ kind: 'item', value: 'a' })
    expect(discards).toEqual(outcome === discarded ? ['early'] : [])
  })
})

/** Evicts the buffered entries with these values, in this order. */
const evict =
  (...values: readonly number[]) =>
  ({ buffered }: QueueOverflow<number>): OverflowAction<number> => ({
    kind: 'evict',
    entries: values.flatMap((value) => buffered.filter((entry) => entry.value === value)),
  })

describe('a custom overflow strategy', () => {
  it('sees the incoming value and the buffered ones only when a value would have to wait', () => {
    const seen: unknown[] = []
    const { queue } = weighted({
      capacity: { count: 3, weight: 6 },
      overflow: ({ incoming, buffered }) => {
        seen.push([incoming.value, incoming.weight, buffered.map(({ value }) => value)])
        seen.push(buffered.map(({ weight }) => weight))
        return { kind: 'wait' }
      },
    })
    for (const value of [1, 3, 2]) expect(queue.tryEnqueue(value)).toEqual(accepted)
    expect(seen).toEqual([])
    expect(queue.tryEnqueue(4)).toEqual(full)
    expect(seen).toEqual([
      [4, 4, [1, 3, 2]],
      [1, 3, 2],
    ])
    expect(() => queue.tryEnqueue(7)).toThrow(RangeError)
    queue.close()
    expect(() => queue.tryEnqueue(4)).toThrow(ClosedError)
    expect(seen).toHaveLength(2)
  })

  it('decides for each value whether it waits, is refused or is discarded', async () => {
    const actions = ['wait', 'reject', 'discard', 'wait'] as const
    let calls = 0
    const { queue, discards, drain } = weighted({
      capacity: { count: 1 },
      overflow: () => ({ kind: actions[calls++] ?? 'reject' }),
    })
    queue.tryEnqueue(1)
    const waiting = queue.enqueue(2)
    await expect(queue.enqueue(3)).rejects.toBeInstanceOf(QueueFullError)
    expect(await queue.enqueue(4)).toEqual(discarded)
    await expect(queue.enqueue(5)).rejects.toBeInstanceOf(WaiterLimitError)
    expect(discards).toEqual([[4, 'overflow']])
    expect(drain()).toEqual([1, 2])
    expect(await waiting).toEqual(accepted)
    // A value that waits is accepted once it fits, without another decision.
    expect(calls).toBe(4)
  })

  it('replaces the values it nominates in one step and recovers them oldest first', async () => {
    const events: QueueEvent[] = []
    const { queue, discards, drain } = weighted({
      capacity: { count: 10, weight: 20 },
      overflow: evict(3, 2),
      onEvent: (event) => events.push(event),
    })
    for (const value of [2, 8, 3, 7]) queue.tryEnqueue(value)
    events.length = 0
    expect(await queue.enqueue(5)).toEqual(accepted)
    const state = {
      buffered: 3,
      bufferedWeight: 20,
      waitingProducers: 0,
      waitingConsumers: 0,
      closed: false,
      failed: false,
      activeGroups: 0,
      waitingForReadiness: 0,
      intakePaused: false,
    }
    expect(events).toEqual([
      { type: 'item.enqueued', ...state },
      { type: 'item.discarded', ...state },
      { type: 'item.discarded', ...state },
    ])
    expect(discards).toEqual([
      [2, 'overflow'],
      [3, 'overflow'],
    ])
    expect(drain()).toEqual([8, 7, 5])
  })

  it('evicts nothing if that would not make enough room', async () => {
    const { queue, discards, drain } = weighted({
      capacity: { count: 3, weight: 20 },
      overflow: evict(3, 2),
    })
    for (const value of [2, 3, 15]) queue.tryEnqueue(value)
    expect(() => queue.tryEnqueue(6)).toThrow(RangeError)
    await expect(queue.enqueue(6)).rejects.toBeInstanceOf(RangeError)
    expect(discards).toEqual([])
    expect(drain()).toEqual([2, 3, 15])
  })

  it('cannot nominate anything but entries that are buffered now', async () => {
    const stale: QueueEntry<number>[] = []
    const other = weighted({
      capacity: { count: 1 },
      overflow: ({ buffered }) => {
        stale.push(...buffered)
        return { kind: 'reject' }
      },
    }).queue
    other.tryEnqueue(1)
    other.tryEnqueue(1)
    const invalid: ((overflow: QueueOverflow<number>) => unknown)[] = [
      () => ({ kind: 'evict', entries: [] }),
      () => ({ kind: 'evict' }),
      () => ({ kind: 'evict', entries: [undefined] }),
      () => ({ kind: 'evict', entries: [{ value: 1, weight: 1 }] }),
      () => ({ kind: 'evict', entries: stale }),
      ({ incoming }) => ({ kind: 'evict', entries: [incoming] }),
      ({ buffered: [first] }) => ({ kind: 'evict', entries: [first, first] }),
      () => ({ kind: 'drop' }),
      () => undefined,
      () => Promise.resolve({ kind: 'reject' }),
    ]
    for (const strategy of invalid) {
      const { queue, discards, drain } = weighted({
        capacity: { count: 2 },
        overflow: strategy as () => OverflowAction<number>,
      })
      queue.tryEnqueue(1)
      queue.tryEnqueue(2)
      expect(() => queue.tryEnqueue(3)).toThrow(TypeError)
      await expect(queue.enqueue(3)).rejects.toBeInstanceOf(TypeError)
      expect(discards).toEqual([])
      expect(drain()).toEqual([1, 2])
    }
  })

  it('cannot change the value or weight that it decides about', async () => {
    const actions = ['evict', 'wait'] as const
    let calls = 0
    const { queue, drain } = weighted({
      capacity: { weight: 3 },
      waiters: { producers: 1 },
      overflow: ({ incoming, buffered }) => {
        const mutable: { value: number; weight: number } = incoming
        mutable.value = 9
        mutable.weight = 1
        const kind = actions[calls++] ?? 'reject'
        return kind === 'evict' ? { kind, entries: buffered.slice(0, 1) } : { kind }
      },
    })
    queue.tryEnqueue(1)
    queue.tryEnqueue(2)
    expect(() => queue.tryEnqueue(3)).toThrow(RangeError)
    const waiting = queue.enqueue(3)
    expect(drain()).toEqual([1, 2, 3])
    expect(await waiting).toEqual(accepted)
  })

  it('passes on its own error and leaves the queue as it was', async () => {
    const failure = new Error('undecided')
    const { queue, discards, drain } = weighted({
      capacity: { count: 1 },
      overflow: () => {
        throw failure
      },
    })
    queue.tryEnqueue(1)
    expect(() => queue.tryEnqueue(2)).toThrow(failure)
    await expect(queue.enqueue(2)).rejects.toBe(failure)
    expect(discards).toEqual([])
    expect(drain()).toEqual([1])
    expect(queue.tryEnqueue(3)).toEqual(accepted)
  })

  it('cannot change the queue while it decides, but can read it', async () => {
    const nested: Promise<unknown>[] = []
    const attempts: ((queue: Queue<number>) => unknown)[] = [
      (queue) => queue.tryEnqueue(9),
      (queue) => queue.tryDequeue(),
      (queue) => queue.close(),
      (queue) => queue.dispose(),
      (queue) => queue.enqueue(9),
      (queue) => queue.dequeue(),
      (queue) => queue.items().next(),
    ]
    let refused = 0
    const discards: number[] = []
    const queue: Queue<number> = new Queue<number>({
      capacity: { count: 1 },
      onDiscard: (value) => discards.push(value),
      overflow: ({ buffered }) => {
        for (const attempt of attempts) {
          try {
            const result = attempt(queue)
            if (result instanceof Promise) nested.push(result)
          } catch (error) {
            expect(String(error)).toContain('overflow strategy')
            refused++
          }
        }
        expect(queue.snapshot()).toMatchObject({ buffered: 1, closed: false })
        return { kind: 'evict', entries: buffered }
      },
    })
    queue.tryEnqueue(1)
    expect(queue.tryEnqueue(2)).toEqual(accepted)
    expect(refused).toBe(4)
    expect(nested).toHaveLength(3)
    for (const call of nested) await expect(call).rejects.toThrow('overflow strategy')
    expect(discards).toEqual([1])
    expect(queue.tryDequeue()).toEqual({ kind: 'item', value: 2 })
  })

  it('can let a value pass producers that wait, who then use what space is left', async () => {
    const { queue, discards, drain } = weighted({
      capacity: { weight: 10 },
      waiters: { producers: 3 },
      overflow: ({ incoming, buffered }) =>
        incoming.value === 1 ? { kind: 'evict', entries: buffered } : { kind: 'wait' },
    })
    queue.tryEnqueue(8)
    const waiting = [queue.enqueue(6), queue.enqueue(3), queue.enqueue(7)]
    // It would fit, but others wait.
    expect(await queue.enqueue(1)).toEqual(accepted)
    expect(discards).toEqual([[8, 'overflow']])
    expect(await Promise.all(waiting.slice(0, 2))).toEqual([accepted, accepted])
    expect(queue.snapshot()).toMatchObject({ bufferedWeight: 10, waitingProducers: 1 })
    expect(drain()).toEqual([1, 6, 3, 7])
  })

  it('leaves the value with a producer that is interrupted meanwhile', async () => {
    const controller = new AbortController()
    const { scope, expire } = lateScope()
    let interrupt = () => controller.abort('stopped')
    const { queue, discards, drain } = weighted({
      capacity: { count: 1 },
      overflow: ({ buffered }) => {
        interrupt()
        return { kind: 'evict', entries: buffered }
      },
    })
    queue.tryEnqueue(1)
    await expect(queue.enqueue(2, { signal: controller.signal })).rejects.toBe('stopped')
    // Listeners run once the strategy has decided, so they can use the queue.
    interrupt = expire
    const taken: unknown[] = []
    scope.signal.addEventListener('abort', () => {
      taken.push(queue.tryDequeue(), queue.tryEnqueue(4))
    })
    await expect(queue.enqueue(3, { scope })).rejects.toBeInstanceOf(DeadlineExceededError)
    expect(taken).toEqual([{ kind: 'item', value: 1 }, accepted])
    expect(discards).toEqual([])
    expect(drain()).toEqual([4])
  })

  it('leaves the value with a producer whose clock closes the queue after the decision', async () => {
    let onRead = () => {}
    const { scope } = lateScope(() => onRead())
    const { queue, discards, drain } = weighted({
      capacity: { count: 1 },
      overflow: ({ buffered }) => {
        onRead = () => queue.close()
        return { kind: 'evict', entries: buffered }
      },
    })
    queue.tryEnqueue(1)
    await expect(queue.enqueue(2, { scope })).rejects.toBeInstanceOf(ClosedError)
    expect(discards).toEqual([])
    expect(drain()).toEqual([1])
  })

  it('decides on a queue that stands still while it interrupts other producers', async () => {
    const controller = new AbortController()
    const { queue, discards, drain } = weighted({
      capacity: { weight: 5 },
      waiters: { producers: 2 },
      overflow: ({ incoming, buffered }) => {
        if (incoming.value !== 5) return { kind: 'wait' }
        // The value behind the heavy one now fits, but not beside the incoming one.
        controller.abort('stopped')
        expect(queue.snapshot()).toMatchObject({ buffered: 1, waitingProducers: 1 })
        return { kind: 'evict', entries: buffered }
      },
    })
    queue.tryEnqueue(3)
    const interrupted = queue.enqueue(4, { signal: controller.signal })
    const next = queue.enqueue(2)
    expect(queue.tryEnqueue(5)).toEqual(accepted)
    await expect(interrupted).rejects.toBe('stopped')
    expect(discards).toEqual([[3, 'overflow']])
    expect(drain()).toEqual([5, 2])
    expect(await next).toEqual(accepted)
  })

  it('serves other producers after a decision that fails', async () => {
    const controller = new AbortController()
    const { queue, drain } = weighted({
      capacity: { weight: 5 },
      waiters: { producers: 2 },
      overflow: ({ incoming }) => {
        if (incoming.value !== 5) return { kind: 'wait' }
        controller.abort('stopped')
        throw new Error('undecided')
      },
    })
    queue.tryEnqueue(3)
    const interrupted = queue.enqueue(4, { signal: controller.signal })
    const next = queue.enqueue(2)
    expect(() => queue.tryEnqueue(5)).toThrow('undecided')
    await expect(interrupted).rejects.toBe('stopped')
    expect(await next).toEqual(accepted)
    expect(drain()).toEqual([3, 2])
  })

  it('validates its decision against a queue that a clock used meanwhile', async () => {
    let onRead = () => {}
    const { scope } = lateScope(() => onRead())
    const { queue, discards, drain } = weighted({
      capacity: { count: 2 },
      overflow: ({ buffered }) => {
        onRead = () => {
          onRead = () => {}
          queue.tryDequeue()
          queue.tryEnqueue(3)
        }
        return { kind: 'evict', entries: buffered.slice(0, 1) }
      },
    })
    queue.tryEnqueue(1)
    queue.tryEnqueue(2)
    await expect(queue.enqueue(4, { scope })).rejects.toBeInstanceOf(TypeError)
    expect(discards).toEqual([])
    expect(drain()).toEqual([2, 3])
  })

  it('can refuse or discard for a queue without a buffer, but has nothing to evict', () => {
    const actions = ['wait', 'reject', 'discard', 'evict'] as const
    const { queue, discards } = weighted({
      capacity: { count: 0 },
      waiters: { producers: 1 },
      overflow: ({ incoming, buffered }) => {
        const kind = actions[incoming.value - 1] ?? 'reject'
        return kind === 'evict' ? { kind, entries: buffered } : { kind }
      },
    })
    expect([1, 2, 3].map((value) => queue.tryEnqueue(value))).toEqual([full, full, discarded])
    expect(() => queue.tryEnqueue(4)).toThrow(TypeError)
    expect(discards).toEqual([[3, 'overflow']])
  })
})

describe('an eviction during a delivery', () => {
  it('never delivers a value that was evicted while the clock of its consumer was read', async () => {
    let onRead = () => {}
    const { scope } = lateScope(() => onRead())
    const { queue, discards } = weighted({ capacity: { count: 1 }, overflow: 'evict-oldest' })
    const waiting = queue.dequeue({ scope })
    onRead = () => {
      onRead = () => {}
      queue.tryEnqueue(2)
    }
    queue.tryEnqueue(1)
    expect(await waiting).toEqual({ kind: 'item', value: 2 })
    expect(discards).toEqual([[1, 'overflow']])
    expect(queue.snapshot()).toMatchObject({ buffered: 0, bufferedWeight: 0 })
  })

  it('never accepts a producer whose space was taken while its clock was read', async () => {
    let onRead = () => {}
    const { scope } = lateScope(() => onRead())
    const { queue, discards, drain } = weighted({
      capacity: { weight: 5 },
      waiters: { producers: 1 },
      overflow: ({ incoming, buffered }) =>
        incoming.value === 4 ? { kind: 'evict', entries: buffered } : { kind: 'wait' },
    })
    for (const value of [2, 3]) queue.tryEnqueue(value)
    let settled = false
    const waiting = queue.enqueue(2, { scope }).then(() => (settled = true))
    onRead = () => {
      onRead = () => {}
      queue.tryEnqueue(4)
    }
    expect(queue.tryDequeue()).toEqual({ kind: 'item', value: 2 })
    expect(queue.snapshot()).toMatchObject({ bufferedWeight: 4, waitingProducers: 1 })
    await Promise.resolve()
    expect(settled).toBe(false)
    expect(discards).toEqual([[3, 'overflow']])
    expect(drain()).toEqual([4, 2])
    await waiting
  })
})

describe('an enqueue by an observer during a delivery', () => {
  const expectations = {
    reject: { outcome: full, delivered: 'a', expected: [] },
    'discard-incoming': { outcome: discarded, delivered: 'a', expected: ['b'] },
    'evict-oldest': { outcome: accepted, delivered: 'b', expected: ['a'] },
  }

  it.each(['reject', 'discard-incoming', 'evict-oldest'] as const)(
    'finds the queue full with %s, although a consumer waits',
    async (overflow) => {
      const { outcome, delivered, expected } = expectations[overflow]
      const outcomes: unknown[] = []
      const discards: string[] = []
      const queue: Queue<string> = new Queue<string>({
        capacity: { count: 1 },
        overflow,
        onDiscard: (value) => discards.push(value),
        onEvent: ({ type }) => {
          if (type === 'item.enqueued' && outcomes.length === 0) {
            outcomes.push('pending')
            outcomes.push(queue.tryEnqueue('b'))
          }
        },
      })
      const waiting = queue.dequeue()
      expect(queue.tryEnqueue('a')).toEqual(accepted)
      expect(outcomes).toEqual(['pending', outcome])
      expect(await waiting).toEqual({ kind: 'item', value: delivered })
      expect(discards).toEqual(expected)
      expect(queue.snapshot().buffered).toBe(0)
    },
  )
})

describe('discard handling after an overflow', () => {
  it('receives every value once, even if it throws or rejects', async () => {
    const events: QueueEvent[] = []
    const seen: number[] = []
    const queue = new Queue<number>({
      capacity: { count: 3 },
      overflow: ({ buffered }) => ({ kind: 'evict', entries: buffered }),
      onEvent: (event) => {
        events.push(event)
        throw new Error('observer failed')
      },
      onDiscard: (value) => {
        seen.push(value)
        if (value === 1) throw new Error('thrown')
        return value === 2 ? Promise.reject(new Error('rejected')) : undefined
      },
    })
    for (const value of [1, 2, 3]) queue.tryEnqueue(value)
    events.length = 0
    expect(await queue.enqueue(4)).toEqual(accepted)
    expect(seen).toEqual([1, 2, 3])
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0)
    })
    expect(
      events.map((event) => ('error' in event ? [event.type, String(event.error)] : event.type)),
    ).toEqual([
      'item.enqueued',
      'item.discarded',
      ['discard.failed', 'Error: thrown'],
      'item.discarded',
      'item.discarded',
      ['discard.failed', 'Error: rejected'],
    ])
    expect(queue.snapshot().buffered).toBe(1)
  })

  it('still receives earlier values once when it disposes the queue', () => {
    const seen: [number, DiscardReason][] = []
    const queue: Queue<number> = new Queue<number>({
      capacity: { count: 2 },
      overflow: ({ buffered }) => ({ kind: 'evict', entries: buffered }),
      onDiscard: (value, reason) => {
        seen.push([value, reason])
        queue.dispose()
      },
    })
    for (const value of [1, 2, 3]) queue.tryEnqueue(value)
    expect(seen).toEqual([
      [1, 'overflow'],
      [2, 'overflow'],
      [3, 'disposed'],
    ])
  })

  it.each(['close', 'dispose'] as const)(
    'follows %s() while producers wait, who keep their values',
    async (end) => {
      const { queue, discards, drain } = weighted({
        capacity: { count: 2 },
        overflow: ({ incoming, buffered }) =>
          incoming.value > 4 ? { kind: 'evict', entries: buffered.slice(0, 1) } : { kind: 'wait' },
      })
      for (const value of [1, 2]) queue.tryEnqueue(value)
      const waiting = [queue.enqueue(3), queue.enqueue(4)]
      queue.tryEnqueue(5)
      queue[end]()
      for (const wait of waiting) await expect(wait).rejects.toBeInstanceOf(ClosedError)
      expect(() => queue.tryEnqueue(6)).toThrow(ClosedError)
      const disposed: [number, DiscardReason][] = [
        [2, 'disposed'],
        [5, 'disposed'],
      ]
      expect(discards).toEqual([[1, 'overflow'], ...(end === 'dispose' ? disposed : [])])
      expect(drain()).toEqual(end === 'dispose' ? [] : [2, 5])
    },
  )

  describe('of a value enqueued while an eviction is reported', () => {
    const aborted = new Error('aborted')

    /** Evicts a value whose handler takes the steps, after a nested value was told to wait. */
    function nest(producers: number, steps: readonly ('abort' | 'close' | 'dispose')[]) {
      const controller = new AbortController()
      const refusals: string[] = []
      let nested: Promise<unknown> = Promise.resolve()
      let evicting = false
      const queue: Queue<string> = new Queue<string>({
        capacity: { count: 1 },
        waiters: { producers },
        overflow: ({ incoming, buffered }) =>
          incoming.value === 'nested' ? { kind: 'wait' } : { kind: 'evict', entries: buffered },
        onDiscard: () => {
          for (const step of steps) {
            if (step === 'abort') controller.abort(aborted)
            else queue[step]()
          }
        },
        onEvent: ({ type }) => {
          if (type === 'producer.refused') refusals.push(type)
          if (type !== 'item.enqueued' || !evicting) return
          evicting = false
          nested = queue.enqueue('nested', { signal: controller.signal })
          nested.catch(() => {})
        },
      })
      queue.tryEnqueue('a')
      evicting = true
      expect(queue.tryEnqueue('b')).toEqual(accepted)
      return { nested, queue, refusals }
    }

    it.each([
      ['abort and close', ['abort', 'close']],
      ['abort and dispose', ['abort', 'dispose']],
      ['abort', ['abort']],
    ] as const)('interrupts it if the handler does %s', async (_name, steps) => {
      const { nested, queue, refusals } = nest(1, steps)
      await expect(nested).rejects.toBe(aborted)
      expect(refusals).toEqual([])
      expect(queue.snapshot().waitingProducers).toBe(0)
    })

    it.each([
      ['close and abort', ['close', 'abort']],
      ['dispose and abort', ['dispose', 'abort']],
      ['close', ['close']],
    ] as const)('ends it as closed if the handler does %s', async (_name, steps) => {
      const { nested, queue, refusals } = nest(1, steps)
      await expect(nested).rejects.toBeInstanceOf(ClosedError)
      expect(refusals).toEqual([])
      expect(queue.snapshot().waitingProducers).toBe(0)
    })

    it.each([
      ['abort and close', ['abort', 'close']],
      ['close and abort', ['close', 'abort']],
    ] as const)(
      'refuses it before the handler does %s if nobody can wait',
      async (_name, steps) => {
        const { nested, refusals } = nest(0, steps)
        await expect(nested).rejects.toBeInstanceOf(WaiterLimitError)
        expect(refusals).toEqual(['producer.refused'])
      },
    )
  })

  it.each([
    ['the built-in strategy', 'wait'],
    ['a custom strategy', (): OverflowAction<string> => ({ kind: 'wait' })],
  ] as const)('refuses a value while the line is full, with %s', async (_name, overflow) => {
    let nested: Promise<unknown> = Promise.resolve()
    const queue: Queue<string> = new Queue<string>({
      capacity: { count: 1 },
      waiters: { producers: 1 },
      overflow,
      onEvent: ({ type }) => {
        // The waiting producer has yet to get the space that this frees.
        if (type === 'item.dequeued') nested = queue.enqueue('c')
      },
    })
    queue.tryEnqueue('a')
    const waiting = queue.enqueue('b')
    queue.tryDequeue()
    await expect(nested).rejects.toBeInstanceOf(WaiterLimitError)
    expect(await waiting).toEqual(accepted)
  })

  it('reports refused producers and discarded values to the observer', async () => {
    const types: string[] = []
    for (const overflow of ['reject', 'discard-incoming'] as const) {
      const queue = new Queue<number>({
        capacity: { count: 1 },
        overflow,
        onEvent: ({ type, buffered }) => types.push(`${type} ${buffered}`),
      })
      queue.tryEnqueue(1)
      await queue.enqueue(2).catch(() => {})
    }
    expect(types).toEqual([
      'item.enqueued 1',
      'producer.refused 1',
      'item.enqueued 1',
      'item.discarded 1',
    ])
  })
})

describe('the overflow option', () => {
  it('needs no limit on producers if none will wait, and refuses one', () => {
    for (const overflow of ['reject', 'discard-incoming', 'evict-oldest'] as const) {
      expect(new Queue({ capacity: { weight: 1 }, overflow }).snapshot().buffered).toBe(0)
      const pointless = { capacity: { count: 1 }, waiters: { producers: 1 }, overflow }
      expect(() => new Queue(pointless)).toThrow(TypeError)
    }
    expect(() => new Queue({ capacity: { weight: 1 }, overflow: 'wait' })).toThrow(TypeError)
    const custom = () => ({ kind: 'wait' }) as const
    expect(() => new Queue({ capacity: { weight: 1 }, overflow: custom })).toThrow(TypeError)
  })

  it('must name a known strategy that can take effect', () => {
    const capacity = { count: 1 }
    expect(() => new Queue({ overflow: 'reject' })).toThrow(TypeError)
    expect(() => new Queue({ capacity: { count: 0 }, overflow: 'evict-oldest' })).toThrow(TypeError)
    expect(() => new Queue({ capacity, overflow: 'evict' as unknown as 'wait' })).toThrow(TypeError)
    expect(new Queue({ capacity, overflow: undefined }).tryEnqueue(1)).toEqual(accepted)
  })
})
