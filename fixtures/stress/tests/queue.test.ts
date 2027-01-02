import {
  Queue,
  type AcceptedItem,
  type DequeuedItem,
  type DiscardedItem,
  type EnqueueOptions,
  type EnqueueResult,
  type QueueOptions,
  type QueueScheduler,
  type QueueWaitOptions,
  type ReadinessOptions,
  type TryEnqueueOptions,
} from '@resiliencejs/admission'
import { Duration } from '@resiliencejs/time'
import { describe, expect, it } from 'vitest'
import { executeWorkload } from '../src/harness.ts'
import type { QueueWorkloadOptions } from '../src/queues.ts'
import { queueBackpressure } from '../src/workloads/queue-backpressure.ts'
import { queueScheduling } from '../src/workloads/queue-scheduling.ts'
import { queueStorm } from '../src/workloads/queue-storm.ts'
import { expectReplayedFailure } from './expect-replayed-failure.ts'
import './expose-gc.ts'

type Create = NonNullable<QueueWorkloadOptions['create']>

/** Drops a value whose consumer is interrupted just after it was served. */
class LossyQueue<T> extends Queue<T> {
  override async dequeue(options?: QueueWaitOptions): Promise<DequeuedItem<T>> {
    const item = await super.dequeue(options)
    options?.signal?.throwIfAborted()
    return item
  }
}

/** Tells a producer that was interrupted just after its value was accepted to keep that value. */
class RegretfulQueue<T> extends Queue<T> {
  override async enqueue(
    value: T,
    options?: EnqueueOptions,
  ): Promise<AcceptedItem | DiscardedItem> {
    const result = await super.enqueue(value, options)
    options?.signal?.throwIfAborted()
    return result
  }
}

/** Forgets what could interrupt every tenth consumer. */
class DeafQueue<T> extends Queue<T> {
  #calls = 0

  override dequeue(options?: QueueWaitOptions): Promise<DequeuedItem<T>> {
    this.#calls += 1
    return super.dequeue(this.#calls % 10 === 0 ? undefined : options)
  }
}

/** Keeps every value it was ever offered. */
class HoardingQueue<T> extends Queue<T> {
  readonly #values: T[] = []

  override enqueue(value: T, options?: EnqueueOptions): Promise<AcceptedItem | DiscardedItem> {
    this.#values.push(value)
    return super.enqueue(value, options)
  }

  override tryEnqueue(value: T, options?: TryEnqueueOptions): EnqueueResult {
    this.#values.push(value)
    return super.tryEnqueue(value, options)
  }
}

/** Lets values live for two seconds longer than it was told. */
class StaleQueue<T> extends Queue<T> {
  override tryEnqueue(value: T, options?: TryEnqueueOptions): EnqueueResult {
    const lifetime = options?.item?.lifetime
    if (!(lifetime instanceof Duration)) throw new TypeError('Expected a lifetime')
    return super.tryEnqueue(value, { item: { lifetime: lifetime.add(Duration.seconds(2)) } })
  }
}

/** Never answers every hundredth producer that asks whether it is ready. */
class SilentQueue<T> extends Queue<T> {
  #calls = 0

  override whenReady(options?: ReadinessOptions): Promise<void> {
    this.#calls += 1
    return this.#calls % 100 === 0 ? new Promise(() => {}) : super.whenReady(options)
  }
}

const lossy: Create = (options) => new LossyQueue(options)
const regretful: Create = (options) => new RegretfulQueue(options)
const deaf: Create = (options) => new DeafQueue(options)
const hoarding: Create = (options) => new HoardingQueue(options)
const stale: Create = (options) => new StaleQueue(options)
const silent: Create = (options) => new SilentQueue(options)

/** Delivers the newest value first. */
const reversed: Create = <T>(options: QueueOptions<T>) => {
  if (options.capacity?.count === 0) return new Queue(options)
  const schedule: QueueScheduler<T> = ({ eligible }) => {
    const entry = eligible.at(-1)
    return entry === undefined ? { kind: 'wait' } : { kind: 'select', entry }
  }
  return new Queue({ ...options, order: { schedule } })
}

/** Never raises a priority. */
const ageless: Create = (options) => {
  const { priority } = options.order ?? {}
  return new Queue(priority === undefined ? options : { ...options, order: { priority } })
}

/** Gives every group the same share. */
const equalizing: Create = (options) => {
  const { fairBy, priority } = options.order ?? {}
  if (fairBy === undefined || priority === undefined) return new Queue(options)
  return new Queue({ ...options, order: { fairBy, priority, ageByOneEvery: '1s' } })
}

/** Keeps quiet about every tenth value that it discards. */
const secretive: Create = (options) => {
  let discards = 0
  return new Queue({
    ...options,
    onDiscard: (value, reason) => {
      discards += 1
      return discards % 10 === 0 ? undefined : options.onDiscard?.(value, reason)
    },
  })
}

/** Resumes intake too early. */
const hasty: Create = (options) =>
  new Queue({ ...options, watermarks: { count: { high: 12, low: 8 } } })

describe('queue storm', () => {
  it('passes when every value has one owner', async () => {
    const result = await executeWorkload(queueStorm({ size: 6_000 }), { seed: 255n })
    expect(result.output).toMatch(/^PASS queue-storm seed=255 operations=\d+ retained=\d+$/)
  })

  it.each([
    { defect: 'drops a value during a handoff', create: lossy, message: /values without an owner/ },
    {
      defect: 'returns a value that it delivered',
      create: regretful,
      message: /Value \d+ went to (returned|consumer) after it went to/,
    },
    { defect: 'misses interruptions', create: deaf, message: /succeeded after its interruption/ },
    { defect: 'reverses values', create: reversed, message: /was delivered after value/ },
    { defect: 'retains values', create: hoarding, message: /Retained \d+ tracked/ },
  ])('reports a queue that $defect, and replays it', async ({ create, message }) => {
    await expectReplayedFailure(queueStorm({ size: 6_000, create }), message)
  })
})

describe('queue scheduling', () => {
  it('passes when every choice follows the live jobs', async () => {
    const result = await executeWorkload(queueScheduling({ size: 6_000 }), { seed: 255n })
    expect(result.output).toMatch(/^PASS queue-scheduling seed=255 operations=6000 retained=\d+$/)
  })

  it.each([
    {
      defect: 'keeps expired jobs',
      create: stale,
      message: /after it had expired|Expected job \d+ to be/,
    },
    { defect: 'does not age jobs', create: ageless, message: /was delivered instead of/ },
    { defect: 'ignores shares', create: equalizing, message: /Group \w waited while/ },
    { defect: 'hides discards', create: secretive, message: /was kept|Expected buffered/ },
    { defect: 'retains jobs', create: hoarding, message: /Retained \d+ tracked/ },
  ])('reports a queue that $defect, and replays it', async ({ create, message }) => {
    await expectReplayedFailure(queueScheduling({ size: 6_000, create }), message)
  })
})

describe('queue backpressure', () => {
  it('passes when producers pause, resume and end', async () => {
    const result = await executeWorkload(queueBackpressure({ size: 3_000 }), { seed: 255n })
    expect(result.output).toMatch(/^PASS queue-backpressure seed=255 operations=\d+ retained=\d+$/)
  })

  it.each([
    { defect: 'resumes intake early', create: hasty, message: /Unexpected intake.resumed/ },
    { defect: 'forgets a producer', create: silent, message: /producers made no progress/ },
    { defect: 'retains values', create: hoarding, message: /Retained \d+ tracked/ },
  ])('reports a queue that $defect, and replays it', async ({ create, message }) => {
    await expectReplayedFailure(queueBackpressure({ size: 3_000, create }), message)
  })
})
