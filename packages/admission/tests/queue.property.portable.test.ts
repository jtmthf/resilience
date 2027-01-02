import {
  array,
  assert,
  constantFrom,
  nat,
  oneof,
  property,
  record,
  type Arbitrary,
} from 'fast-check'
import { DeadlineExceededError } from '@resiliencejs/cancellation'
import { ClosedError } from '@resiliencejs/sync'
import { describe, expect, it } from '@fixture/test-runner'
import {
  Queue,
  QueueFullError,
  WaiterLimitError,
  type DequeueResult,
  type OverflowAction,
  type QueueComparator,
  type QueueOptions,
  type QueueOverflow,
} from '../src/index.js'
import { lateScope } from './late-clock.js'

const keys = [0, 1, 2, 3, 4, 5]
/** Expiry of these scopes enqueues a value and tries to take one from an abort listener. */
const reentrant = new Set([2, 3])
/** Expiry of this scope then disposes the queue. */
const disposing = 3
/** Expiry of these scopes closes the queue and aborts the calls of another key, in either order. */
const abortsThenCloses = 4
const closesThenAborts = 5
const abortedByListener = 0

const action = oneof(
  { weight: 10, arbitrary: record({ type: constantFrom('dequeue', 'enqueue'), key: nat(5) }) },
  {
    weight: 3,
    arbitrary: record({ type: constantFrom('abort', 'cancel', 'elapse'), key: nat(5) }),
  },
  { weight: 5, arbitrary: record({ type: constantFrom('tryEnqueue', 'tryDequeue', 'resume') }) },
  { weight: 1, arbitrary: record({ type: constantFrom('close', 'dispose') }) },
)

type Action = typeof action extends Arbitrary<infer Value> ? Value : never

/** Random runs rarely close the queue around an interruption while another call looks for a peer. */
const closuresWhileLooking = [abortsThenCloses, closesThenAborts].flatMap((key) =>
  (['dequeue', 'enqueue'] as const).flatMap((peer) =>
    (['dequeue', 'enqueue'] as const).map((call): [Action[]] => [
      [
        { type: peer, key },
        { type: peer, key: abortedByListener },
        { type: 'elapse', key },
        { type: call, key: abortedByListener },
      ],
    ]),
  ),
)

/** Nor do they often close it while several deadlines have passed unnoticed. */
const closuresWhileOverdue = (['dequeue', 'enqueue'] as const).flatMap((type) =>
  [
    [2, 1],
    [abortsThenCloses, abortedByListener],
    [closesThenAborts, abortsThenCloses],
    [disposing, closesThenAborts],
  ].flatMap((waiting) =>
    (['close', 'dispose', 'tryDequeue', 'tryEnqueue'] as const).map((last): [Action[]] => [
      [
        ...waiting.map((key) => ({ type, key })),
        ...waiting.filter((key) => key > 1).map((key) => ({ type: 'elapse' as const, key })),
        { type: type === 'dequeue' ? 'enqueue' : 'dequeue', key: abortedByListener },
        { type: last },
      ],
    ]),
  ),
)

const describeResult = (result: DequeueResult<number>) =>
  result.kind === 'item' ? `item ${result.value}` : result.kind

/** Every third value weighs twice as much as the others. */
const weigh = (value: number) => (value % 3 === 0 ? 2 : 1)

/** Many values rank the same. */
const rank = (value: number) => [0, 1, 0, -1, 1][value % 5] ?? 0

const incomparable = new Error('incomparable')
/** Comparing these fails, unless the queue is empty when they arrive. */
const isIncomparable = (value: number) => value % 7 === 6

const compare: QueueComparator<number> = (left, right, leftMetadata, rightMetadata) => {
  const incoming = leftMetadata.arrival > rightMetadata.arrival ? left : right
  if (isIncomparable(incoming)) throw incomparable
  return rank(right) - rank(left)
}

/** Decides by value: wait, discard, evict the newest value, or evict all but the oldest. */
function decide({ incoming, buffered }: QueueOverflow<number>): OverflowAction<number> {
  if (incoming.value % 4 === 0) return { kind: 'wait' }
  if (incoming.value % 4 === 1) return { kind: 'discard' }
  const victims = incoming.value % 4 === 2 ? buffered.slice(-1) : buffered.slice(1)
  return victims.length === 0
    ? { kind: 'reject' }
    : { kind: 'evict', entries: victims.toReversed() }
}

interface Limits {
  readonly overflow?: 'reject' | 'discard-incoming' | 'evict-oldest' | 'evict-lowest' | 'custom'
  readonly order?: 'priority' | 'comparator'
  readonly count: number
  readonly weight: number
  readonly producers: number
  readonly consumers: number
}

interface ConsumerWait {
  readonly side: 'consumer'
  readonly key: number
  outcome: string
}

interface ProducerWait {
  readonly side: 'producer'
  readonly key: number
  readonly value: number
  outcome: string
}

type Wait = ProducerWait | ConsumerWait

/** The rules of models/queue, with lists for all queues. Values are numbered as they are offered. */
class QueueRules {
  readonly waits: Wait[] = []
  /** What each immediate call returned. */
  readonly immediate: string[] = []
  /** Oldest first. */
  readonly buffer: number[] = []
  readonly discarded: number[] = []
  phase: 'open' | 'closed' | 'disposed' = 'open'
  readonly #limits: Limits
  readonly #aborted = new Set<number>()
  readonly #ended = new Map<number, string>()
  readonly #overdue = new Set<number>()
  /** Calls that look for a peer. The first interruption or closure ends them, as it ends a wait. */
  readonly #looking = new Set<{ readonly key: number; outcome: string }>()
  #sent = 0
  #delivering = false

  constructor(limits: Limits) {
    this.#limits = limits
  }

  pending<Side extends Wait['side']>(side: Side) {
    return this.waits.filter(
      (wait): wait is Extract<Wait, { side: Side }> =>
        wait.side === side && wait.outcome === 'pending',
    )
  }

  get bufferedWeight() {
    return this.buffer.reduce((total, value) => total + weigh(value), 0)
  }

  #interrupt(key: number, outcome: string): void {
    const producers = this.pending('producer').some((wait) => wait.key === key)
    for (const wait of [...this.waits, ...this.#looking]) {
      if (wait.key === key && wait.outcome === 'pending') wait.outcome = outcome
    }
    if (producers) this.#deliver()
  }

  /** Enforces a deadline that has passed, as reading its scope does. */
  #enforce(key: number): void {
    if (!this.#overdue.delete(key)) return
    this.#ended.set(key, 'expired')
    this.#interrupt(key, 'expired')
    if (key === abortsThenCloses) this.abort(abortedByListener)
    if (key === abortsThenCloses || key === closesThenAborts) this.close()
    if (key === closesThenAborts) this.abort(abortedByListener)
    if (!reentrant.has(key)) return
    this.tryEnqueue()
    this.tryDequeue()
    if (key === disposing) this.dispose()
  }

  #fits(value: number): boolean {
    const { count, weight } = this.#limits
    return this.buffer.length < count && this.bufferedWeight + weigh(value) <= weight
  }

  /** Buffers the value, or returns false if comparing it fails. */
  #place(value: number, victims: readonly number[] = []): boolean {
    const { buffer } = this
    if (this.#limits.order === 'comparator' && buffer.length > 0 && isIncomparable(value)) {
      return false
    }
    this.discarded.push(...victims)
    buffer.splice(0, buffer.length, ...buffer.filter((other) => !victims.includes(other)), value)
    return true
  }

  /** Takes out the oldest of the values that rank highest. */
  #leave(): number | undefined {
    const { buffer } = this
    const highest = Math.max(...buffer.map(rank))
    const index = this.#limits.order && buffer.findIndex((value) => rank(value) === highest)
    return buffer.splice(index ?? 0, 1)[0]
  }

  /**
   * Finds a peer for a call on a queue without a buffer, or nobody during a
   * delivery. Gives up if a listener ends the call or closes the queue.
   */
  #meet<Side extends Wait['side']>(
    side: Side,
    call: { readonly outcome: string },
    outcomeOfPeer: string,
  ): Extract<Wait, { side: Side }> | undefined {
    if (this.#delivering) return undefined
    this.#delivering = true
    let met: Extract<Wait, { side: Side }> | undefined
    while (met === undefined) {
      const [peer] = this.pending(side)
      if (peer === undefined) break
      this.#enforce(peer.key)
      if (call.outcome !== 'pending' || this.phase !== 'open') break
      if (peer.outcome === 'pending') met = peer
    }
    if (met !== undefined) met.outcome = outcomeOfPeer
    this.#delivering = false
    this.#deliver()
    return met
  }

  /** Runs a call that looks for a peer, and returns how it ended or undefined if it has yet to. */
  #look(key: number | undefined, meet: (call: { outcome: string }) => string | undefined) {
    const call = { key: key ?? -1, outcome: 'pending' }
    this.#looking.add(call)
    const met = meet(call)
    this.#looking.delete(call)
    return met ?? (call.outcome === 'pending' ? undefined : call.outcome)
  }

  /** Accepts or refuses the value, or returns undefined if it has to wait. */
  #offer(value: number, key?: number): string | undefined {
    if (this.phase !== 'open') return 'closed'
    if (this.#limits.count === 0 && this.pending('producer').length === 0) {
      return this.#look(key, (call) => this.#meet('consumer', call, `item ${value}`) && 'accepted')
    }
    if (this.pending('producer').length > 0 || !this.#fits(value)) return undefined
    if (!this.#place(value)) return 'incomparable'
    this.#deliver()
    return 'accepted'
  }

  /** What happens to a value that would have to wait, or undefined if it waits. */
  #overflow(value: number): string | undefined {
    const { overflow, count, weight } = this.#limits
    const { buffer } = this
    if (overflow === 'reject') return 'full'
    if (overflow === 'discard-incoming') return this.#discard(value)
    if (overflow === 'evict-oldest') {
      const needed = buffer.findIndex((_, index) => {
        const left = buffer.slice(index + 1)
        const total = left.reduce((sum, other) => sum + weigh(other), weigh(value))
        return left.length < count && total <= weight
      })
      if (!this.#place(value, buffer.slice(0, needed + 1))) return 'incomparable'
    } else if (overflow === 'evict-lowest') {
      const lower = buffer
        .filter((other) => rank(other) < rank(value))
        .toSorted((left, right) => rank(left) - rank(right) || right - left)
      const makesRoom = (victims: readonly number[]) => {
        const left = buffer.filter((other) => !victims.includes(other))
        const total = left.reduce((sum, other) => sum + weigh(other), weigh(value))
        return left.length < count && total <= weight
      }
      if (!makesRoom(lower)) return this.#discard(value)
      const needed = lower.findIndex((_, index) => makesRoom(lower.slice(0, index + 1)))
      const victims = lower.slice(0, needed + 1)
      this.#place(
        value,
        buffer.filter((other) => victims.includes(other)),
      )
    } else if (overflow === 'custom' && value % 4 !== 0) {
      if (value % 4 === 1) return this.#discard(value)
      const victims = value % 4 === 2 ? buffer.slice(-1) : buffer.slice(1)
      if (victims.length === 0) return 'full'
      const left = buffer.filter((other) => !victims.includes(other))
      const total = left.reduce((sum, other) => sum + weigh(other), weigh(value))
      if (left.length >= count || total > weight) return 'invalid'
      if (!this.#place(value, victims)) return 'incomparable'
    } else return undefined
    this.#deliver()
    return 'accepted'
  }

  #discard(value: number): string {
    this.discarded.push(value)
    return 'discarded'
  }

  tryEnqueue(): void {
    const value = this.#sent++
    this.immediate.push(this.#offer(value) ?? this.#overflow(value) ?? 'full')
  }

  #interruption(key: number): string | undefined {
    this.#enforce(key)
    return this.#ended.get(key) ?? (this.#aborted.has(key) ? 'abort' : undefined)
  }

  #crowded(side: 'producer' | 'consumer'): string | undefined {
    return this.pending(side).length >= this.#limits[`${side}s`] ? 'crowded' : undefined
  }

  enqueue(key: number): void {
    const value = this.#sent++
    const settled =
      this.#interruption(key) ??
      this.#offer(value, key) ??
      this.#overflow(value) ??
      this.#crowded('producer')
    this.waits.push({ side: 'producer', key, value, outcome: settled ?? 'pending' })
  }

  #deliver(): void {
    if (this.#delivering) return
    this.#delivering = true
    for (;;) {
      const [producer] = this.pending('producer')
      const [consumer] = this.pending('consumer')
      if (consumer && this.buffer.length > 0) {
        if (this.#overdue.has(consumer.key)) this.#enforce(consumer.key)
        else consumer.outcome = `item ${this.#leave()}`
      } else if (consumer && this.phase !== 'open') this.#endCalls()
      else if (producer && this.#fits(producer.value)) {
        if (this.#overdue.has(producer.key)) this.#enforce(producer.key)
        else producer.outcome = this.#place(producer.value) ? 'accepted' : 'incomparable'
      } else if (producer && consumer) {
        if (this.#overdue.has(consumer.key)) this.#enforce(consumer.key)
        else if (this.#overdue.has(producer.key)) this.#enforce(producer.key)
        else {
          producer.outcome = 'accepted'
          consumer.outcome = `item ${producer.value}`
        }
      } else break
    }
    this.#delivering = false
  }

  /** Deadlines that had passed come before the closure. Nothing is delivered meanwhile. */
  #endCalls(): void {
    const delivering = this.#delivering
    this.#delivering = true
    for (const wait of [...this.pending('producer'), ...this.pending('consumer')]) {
      if (wait.outcome === 'pending') this.#enforce(wait.key)
    }
    const ended: { outcome: string }[] = [...this.#looking, ...this.pending('producer')]
    // Only consumers that a buffered value could still reach go on waiting.
    if (this.buffer.length === 0) ended.push(...this.pending('consumer'))
    for (const call of ended) if (call.outcome === 'pending') call.outcome = 'closed'
    this.#delivering = delivering
    this.#deliver()
  }

  close(): void {
    if (this.phase !== 'open') return
    this.phase = 'closed'
    this.#endCalls()
  }

  dispose(): void {
    if (this.phase === 'disposed' || (this.phase === 'closed' && this.buffer.length === 0)) return
    this.phase = 'disposed'
    this.discarded.push(...this.buffer.splice(0))
    this.#endCalls()
  }

  get #refusal(): string | undefined {
    return this.phase !== 'open' && this.buffer.length === 0 ? 'closed' : undefined
  }

  #take(key?: number): string | undefined {
    if (this.pending('consumer').length > 0) return undefined
    if (this.#limits.count === 0) {
      return this.#look(key, (call) => {
        const producer = this.#meet('producer', call, 'accepted')
        return producer && `item ${producer.value}`
      })
    }
    if (this.buffer.length === 0) return undefined
    const value = this.#leave()
    this.#deliver()
    return `item ${value}`
  }

  tryDequeue(): void {
    this.immediate.push(this.#take() ?? this.#refusal ?? 'empty')
  }

  dequeue(key: number): void {
    const settled =
      this.#interruption(key) ?? this.#take(key) ?? this.#refusal ?? this.#crowded('consumer')
    this.waits.push({ side: 'consumer', key, outcome: settled ?? 'pending' })
  }

  elapse(key: number): void {
    if (!this.#ended.has(key)) this.#overdue.add(key)
  }

  abort(key: number): void {
    this.#aborted.add(key)
    this.#interrupt(key, this.#overdue.has(key) ? 'expired' : 'abort')
  }

  cancel(key: number): void {
    this.#enforce(key)
    if (this.#ended.has(key)) return
    this.#ended.set(key, 'cancel')
    this.#interrupt(key, 'cancel')
  }
}

/** How a call failed, in the words of the rules. */
function describeFailure(reason: unknown): string {
  if (ClosedError.is(reason)) return 'closed'
  if (WaiterLimitError.is(reason)) return 'crowded'
  if (QueueFullError.is(reason)) return 'full'
  if (reason instanceof RangeError) return 'invalid'
  if (reason === incomparable) return 'incomparable'
  return reason instanceof DeadlineExceededError ? 'expired' : String(reason)
}

const unbounded = { count: Infinity, weight: Infinity, producers: 0, consumers: Infinity }

describe('Queue properties', () => {
  it.each<[string, Limits, QueueOptions<number>]>([
    ['an unbounded', unbounded, {}],
    [
      'a bounded',
      { count: 2, weight: 3, producers: 2, consumers: 2 },
      { capacity: { count: 2, weight: 3 }, waiters: { consumers: 2 } },
    ],
    [
      'a weight-bounded',
      { ...unbounded, weight: 4, producers: 3 },
      { capacity: { weight: 4 }, waiters: { producers: 3 } },
    ],
    [
      'a rendezvous',
      { ...unbounded, count: 0, producers: 2, consumers: 2 },
      { capacity: { count: 0 }, waiters: { producers: 2, consumers: 2 } },
    ],
    ...(['reject', 'discard-incoming', 'evict-oldest'] as const).map(
      (overflow): [string, Limits, QueueOptions<number>] => [
        `a full (${overflow})`,
        { ...unbounded, count: 3, weight: 4, overflow },
        { capacity: { count: 3, weight: 4 }, overflow },
      ],
    ),
    [
      'a full (custom)',
      { ...unbounded, count: 3, weight: 4, producers: 2, overflow: 'custom' },
      { capacity: { count: 3, weight: 4 }, waiters: { producers: 2 }, overflow: decide },
    ],
    [
      'a prioritized',
      { count: 3, weight: 4, producers: 3, consumers: 2, order: 'priority' },
      {
        capacity: { count: 3, weight: 4 },
        waiters: { consumers: 2 },
        order: { priority: rank },
      },
    ],
    [
      'a full prioritized (evict-lowest)',
      { ...unbounded, count: 3, weight: 4, overflow: 'evict-lowest', order: 'priority' },
      { capacity: { count: 3, weight: 4 }, overflow: 'evict-lowest', order: { priority: rank } },
    ],
    [
      'a sorted',
      { ...unbounded, count: 3, weight: 5, producers: 3, order: 'comparator' },
      { capacity: { count: 3, weight: 5 }, order: { compare } },
    ],
    ...(
      [
        ['evict-oldest', 'evict-oldest', 0],
        ['custom', decide, 3],
      ] as const
    ).map(([overflow, strategy, producers]): [string, Limits, QueueOptions<number>] => [
      `a full sorted (${overflow})`,
      { ...unbounded, count: 3, weight: 4, producers, overflow, order: 'comparator' },
      { capacity: { count: 3, weight: 4 }, overflow: strategy, order: { compare } },
    ]),
    [
      'a rejecting rendezvous',
      { ...unbounded, count: 0, overflow: 'reject' },
      { capacity: { count: 0 }, overflow: 'reject' },
    ],
  ])('%s queue gives each value one owner in the right order', async (_name, limits, options) => {
    await assert(
      property(array(action, { maxLength: 40 }), async (actions) => {
        const discarded: number[] = []
        const queue = new Queue<number>({
          ...options,
          weight: weigh,
          onDiscard: (value) => discarded.push(value),
        })
        const rules = new QueueRules(limits)
        const immediate: string[] = []
        const outcomes: Promise<string>[] = []
        /** Values that their producer still owns. */
        const kept: number[] = []
        let sent = 0
        const operations = {
          tryEnqueue: () => {
            const value = sent++
            let outcome: string
            try {
              outcome = queue.tryEnqueue(value).kind
            } catch (error) {
              outcome = describeFailure(error)
            }
            immediate.push(outcome)
            if (outcome !== 'accepted' && outcome !== 'discarded') kept.push(value)
          },
          close: () => queue.close(),
          dispose: () => queue.dispose(),
          tryDequeue: () => void immediate.push(describeResult(queue.tryDequeue())),
        }
        const sources = keys.map((key) => {
          const { scope, expire } = lateScope()
          scope.signal.addEventListener('abort', () => {
            if (scope.cancellation?.source !== 'deadline') return
            const abortOther = () => sources[abortedByListener]?.controller.abort('abort')
            if (key === abortsThenCloses) abortOther()
            if (key === abortsThenCloses || key === closesThenAborts) operations.close()
            if (key === closesThenAborts) abortOther()
            if (!reentrant.has(key)) return
            operations.tryEnqueue()
            operations.tryDequeue()
            if (key === disposing) operations.dispose()
          })
          return { expire, controller: new AbortController(), scope }
        })

        for (const step of actions) {
          if (!('key' in step)) {
            if (step.type === 'resume') await Promise.resolve()
            else {
              operations[step.type]()
              rules[step.type]()
            }
          } else {
            const { type, key } = step
            const source = sources[key]
            if (source === undefined) throw new Error('Expected a source for every key')
            const { expire, controller, scope } = source
            const interruption = { signal: controller.signal, scope }
            rules[type](key)
            if (type === 'abort') controller.abort('abort')
            else if (type === 'cancel') scope.cancel('cancel')
            else if (type === 'elapse') expire()
            else if (type === 'dequeue') {
              outcomes.push(queue.dequeue(interruption).then(describeResult, describeFailure))
            } else {
              const value = sent++
              outcomes.push(
                queue.enqueue(value, interruption).then(
                  ({ kind }) => kind,
                  (reason: unknown) => {
                    kept.push(value)
                    return describeFailure(reason)
                  },
                ),
              )
            }
          }
          const snapshot = queue.snapshot()
          expect(snapshot).toEqual({
            buffered: rules.buffer.length,
            bufferedWeight: rules.bufferedWeight,
            waitingProducers: rules.pending('producer').length,
            waitingConsumers: rules.pending('consumer').length,
            closed: rules.phase !== 'open',
            failed: false,
            activeGroups: 0,
            waitingForReadiness: 0,
            intakePaused: false,
          })
          expect(snapshot.buffered).toBeLessThanOrEqual(limits.count)
          expect(snapshot.bufferedWeight).toBeLessThanOrEqual(limits.weight)
          expect(snapshot.waitingProducers).toBeLessThanOrEqual(limits.producers)
          expect(snapshot.waitingConsumers).toBeLessThanOrEqual(limits.consumers)
        }

        // Serving whoever is left also proves that they were still waiting.
        while (rules.pending('consumer').length > 0) {
          operations.tryEnqueue()
          rules.tryEnqueue()
        }
        while (rules.buffer.length > 0 || rules.pending('producer').length > 0) {
          operations.tryDequeue()
          rules.tryDequeue()
        }
        operations.tryDequeue()
        rules.tryDequeue()
        expect(rules.pending('producer')).toEqual([])
        expect(await Promise.all(outcomes)).toEqual(rules.waits.map(({ outcome }) => outcome))
        expect(immediate).toEqual(rules.immediate)
        expect(discarded).toEqual(rules.discarded)
        // Every value has exactly one owner.
        const owned = [...immediate, ...rules.waits.map(({ outcome }) => outcome)].filter(
          (result) => result.startsWith('item'),
        )
        for (const value of [...discarded, ...kept]) owned.push(`item ${value}`)
        expect(owned.toSorted()).toEqual(
          Array.from({ length: sent }, (_, value) => `item ${value}`).toSorted(),
        )
      }),
      { numRuns: 500, examples: [...closuresWhileLooking, ...closuresWhileOverdue] },
    )
  })
})
