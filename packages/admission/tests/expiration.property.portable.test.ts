import { array, assert, constantFrom, nat, oneof, property, record } from 'fast-check'
import { ClosedError } from '@resiliencejs/sync'
import { Duration } from '@resiliencejs/time'
import { expect, it } from '@fixture/test-runner'
import { WaitExpiredError, type QueueOptions } from '../src/index.js'
import { expiringQueue } from './expiring-queue.js'

const seconds = (count: number) => Duration.seconds(count)

interface Call {
  outcome: string
  /** When its maxWait has passed. */
  readonly until: number
  readonly value?: Value
}

/** What a producer offers. Limits are in seconds, and the deadline is absolute. */
interface Value {
  readonly id: number
  readonly lifetime: number | undefined
  readonly deadline: number | undefined
}

/** Held values are never selected by the scheduler, if there is one. */
const isHeld = ({ id }: Value) => id % 3 === 0

/** The promises of models/queue/Expire.tla, with lists in place of a heap and a timer. */
class Rules {
  readonly calls: Call[] = []
  buffer: { readonly value: Value; readonly end: number }[] = []
  readonly discards: string[] = []
  /** The rules about which outcome comes first that decided a call. */
  readonly precedence = new Set<string>()
  now = 0
  closed = false
  readonly #capacity: number
  readonly #scheduled: boolean

  constructor(capacity: number, scheduled: boolean) {
    this.#capacity = capacity
    this.#scheduled = scheduled
  }

  pending(side: 'producer' | 'consumer'): Call[] {
    return this.calls.filter(
      ({ outcome, value }) =>
        outcome === 'pending' && (value === undefined) === (side === 'consumer'),
    )
  }

  expire(): void {
    const due = this.buffer
      .filter(({ end }) => end <= this.now)
      .toSorted((left, right) => left.end - right.end)
    this.buffer = this.buffer.filter(({ end }) => end > this.now)
    for (const { value } of due) this.discards.push(`${value.id} expired`)
  }

  #accept({ value }: { readonly value: Value }): string {
    const { lifetime = Infinity, deadline = Infinity } = value
    const end = Math.min(this.now + lifetime, deadline)
    if (end <= this.now) {
      this.discards.push(`${value.id} expired`)
      return 'discarded'
    }
    this.buffer.push({ value, end })
    return 'accepted'
  }

  #take(): string | undefined {
    const index = this.buffer.findIndex(({ value }) => !this.#scheduled || !isHeld(value))
    if (index === -1) return undefined
    const [taken] = this.buffer.splice(index, 1)
    return `item ${taken?.value.id}`
  }

  settle(): void {
    this.expire()
    for (;;) {
      const [consumer] = this.pending('consumer')
      const [producer] = this.pending('producer')
      const taken = consumer && this.#take()
      if (consumer && taken !== undefined) consumer.outcome = taken
      else if (producer?.value && this.buffer.length < this.#capacity) {
        producer.outcome = this.#accept({ value: producer.value })
      } else break
    }
    if (!this.closed || this.buffer.length > 0) return
    for (const call of this.pending('consumer')) call.outcome = 'closed'
  }

  enqueue(value: Value, maxWait: number): void {
    this.settle()
    const { deadline = Infinity, lifetime = Infinity } = value
    const isOver = deadline <= this.now || lifetime === 0
    const mustWait = this.pending('producer').length > 0 || this.buffer.length >= this.#capacity
    const call: Call = { outcome: 'pending', until: this.now + maxWait, value }
    // Closure refuses even a value that has expired, and a value that has expired needs no space,
    // so a call that must not wait succeeds with it.
    if (this.closed && isOver) this.precedence.add('closed before expired')
    if (!this.closed && isOver && mustWait && maxWait === 0) {
      this.precedence.add('expired before no wait')
    }
    if (this.closed) call.outcome = 'closed'
    else if (isOver || !mustWait) call.outcome = this.#accept({ value })
    else if (maxWait === 0) call.outcome = 'expired'
    this.calls.push(call)
    this.settle()
  }

  dequeue(maxWait: number): void {
    this.settle()
    const call: Call = { outcome: 'pending', until: this.now + maxWait }
    if (this.pending('consumer').length === 0) call.outcome = this.#take() ?? 'pending'
    // The end of the queue is the better news for a call that must not wait.
    if (call.outcome === 'pending' && this.closed && this.buffer.length === 0) {
      if (maxWait === 0) this.precedence.add('ended before no wait')
      call.outcome = 'closed'
    } else if (call.outcome === 'pending' && maxWait === 0) call.outcome = 'expired'
    this.calls.push(call)
    this.settle()
  }

  tick(): void {
    this.now++
    for (const call of this.calls) {
      if (call.outcome === 'pending' && call.until <= this.now) call.outcome = 'expired'
    }
    this.settle()
  }

  interrupt(index: number): void {
    const call = this.calls[index]
    if (call?.outcome === 'pending') call.outcome = 'interrupted'
    this.settle()
  }

  close(): void {
    this.closed = true
    for (const call of this.pending('producer')) call.outcome = 'closed'
    this.settle()
  }
}

const limit = constantFrom(undefined, undefined, 0, 0, 1, 2, 3)

const action = record({
  // Closing is rare, because little can happen afterwards.
  type: oneof(
    { weight: 8, arbitrary: constantFrom('enqueue') },
    { weight: 4, arbitrary: constantFrom('dequeue', 'tick') },
    { weight: 2, arbitrary: constantFrom('abort') },
    { weight: 1, arbitrary: constantFrom('close') },
  ),
  lifetime: limit,
  deadline: limit,
  maxWait: limit,
  index: nat(12),
})

/** Longer than by default, because few short ones reach every outcome. */
const actionLists = array(action, { minLength: 1, maxLength: 40, size: 'max' })

const outcomeOf = (error: unknown) => {
  if (error === 'stopped') return 'interrupted'
  if (WaitExpiredError.is(error)) return 'expired'
  return ClosedError.is(error) ? 'closed' : String(error)
}

const orders: [string, QueueOptions<string>['order']][] = [
  ['arrival', undefined],
  ['priority', { priority: () => 0 }],
  ['groups', { fairBy: () => 0 }],
  [
    'scheduler',
    {
      schedule: ({ eligible }) => {
        const entry = eligible.find(({ value }) => Number(value) % 3 !== 0)
        return entry === undefined ? { kind: 'wait' } : { kind: 'select', entry }
      },
    },
  ],
]

it.each(orders)(
  'a queue by %s expires values and waits as its rules do',
  async (name, order) => {
    const reached = new Set<string>()
    const precedence = new Set<string>()
    await assert(
      property(actionLists, async (actions) => {
        const { clock, queue, discards, types } = expiringQueue({
          capacity: { count: 3 },
          waiters: { producers: 40 },
          order,
        })
        const start = clock.monotonicNow()
        const rules = new Rules(3, name === 'scheduler')
        const controllers: AbortController[] = []
        const settled: Promise<string>[] = []
        for (const [id, { type, lifetime, deadline, maxWait, index }] of actions.entries()) {
          const controller = new AbortController()
          const options = {
            signal: controller.signal,
            ...(maxWait !== undefined && { maxWait: seconds(maxWait) }),
          }
          if (type === 'enqueue') {
            const value = {
              id,
              lifetime,
              deadline: deadline === undefined ? undefined : rules.now + deadline,
            }
            const limits = {
              lifetime: lifetime === undefined ? undefined : seconds(lifetime),
              deadline:
                value.deadline === undefined ? undefined : start.add(seconds(value.deadline)),
            }
            const call = queue.enqueue(String(id), { ...options, item: limits })
            settled.push(call.then(({ kind }) => kind, outcomeOf))
            rules.enqueue(value, maxWait ?? Infinity)
          } else if (type === 'dequeue') {
            const call = queue.dequeue(options)
            settled.push(call.then(({ value }) => `item ${value}`, outcomeOf))
            rules.dequeue(maxWait ?? Infinity)
          } else if (type === 'tick') {
            clock.advanceBy(seconds(1))
            rules.tick()
          } else if (type === 'abort') {
            const call = index % Math.max(controllers.length, 1)
            controllers[call]?.abort('stopped')
            rules.interrupt(call)
          } else {
            queue.close()
            rules.close()
          }
          if (type === 'enqueue' || type === 'dequeue') controllers.push(controller)
          expect(queue.snapshot()).toMatchObject({
            buffered: rules.buffer.length,
            waitingProducers: rules.pending('producer').length,
            waitingConsumers: rules.pending('consumer').length,
          })
          expect(discards).toEqual(rules.discards)
          const waits = rules.calls.filter(
            ({ outcome, until }) => outcome === 'pending' && until < Infinity,
          )
          const expires = rules.buffer.some(({ end }) => end < Infinity)
          // One timer covers all values, and there is none without any that expires.
          expect(clock.pendingTimerCount).toBe(waits.length + (expires ? 1 : 0))
        }
        expect(types().filter((type) => type === 'item.expired').length).toBe(discards.length)
        queue.dispose()
        for (const call of rules.calls) if (call.outcome === 'pending') call.outcome = 'closed'
        const outcomes = await Promise.all(settled)
        expect(outcomes).toEqual(rules.calls.map(({ outcome }) => outcome))
        for (const rule of rules.precedence) precedence.add(rule)
        for (const outcome of outcomes) reached.add(outcome.split(' ')[0] ?? '')
        expect(clock.pendingTimerCount).toBe(0)
        const everything = [...outcomes, ...discards].map((each) => each.match(/\d+/)?.[0])
        const owned = everything.filter((id) => id !== undefined)
        expect(new Set(owned).size).toBe(owned.length)
      }),
      { numRuns: 300 },
    )
    expect([...reached].toSorted()).toEqual(
      ['accepted', 'closed', 'discarded', 'expired', 'interrupted', 'item'].toSorted(),
    )
    expect([...precedence].toSorted()).toEqual([
      'closed before expired',
      'ended before no wait',
      'expired before no wait',
    ])
  },
  // These runs can exceed the default five seconds on a busy CI runner.
  30_000,
)

it('no value is delivered late or lost if timers never fire', async () => {
  await assert(
    property(actionLists, async (actions) => {
      const { clock, queue, discards } = expiringQueue({ capacity: { count: 3 } }, { late: true })
      const ends = new Map<string, number>()
      const delivered: string[] = []
      let now = 0
      for (const [id, { type, lifetime = Infinity }] of actions.entries()) {
        if (type === 'enqueue') {
          const limits = lifetime === Infinity ? {} : { lifetime: seconds(lifetime) }
          const live = [...ends].filter(([value, end]) => end > now && !delivered.includes(value))
          const result = queue.tryEnqueue(String(id), { item: limits })
          const expected = live.length < 3 ? 'accepted' : 'full'
          expect(result.kind).toBe(lifetime === 0 ? 'discarded' : expected)
          if (result.kind === 'accepted') ends.set(String(id), now + lifetime)
        } else if (type === 'dequeue') {
          const result = queue.tryDequeue()
          const live = [...ends].filter(([value, end]) => end > now && !delivered.includes(value))
          expect(result).toEqual(
            live[0] === undefined ? { kind: 'empty' } : { kind: 'item', value: live[0][0] },
          )
          if (result.kind === 'item') delivered.push(result.value)
        } else if (type === 'tick') {
          clock.advanceBy(seconds(1))
          now++
        }
      }
      queue.dispose()
      await Promise.resolve()
      for (const [value, end] of ends) {
        const reason = end <= now ? 'expired' : 'disposed'
        // A value that was delivered is nowhere else, and any other was discarded for one reason.
        if (!delivered.includes(value)) expect(discards).toContain(`${value} ${reason}`)
        else expect(discards.some((each) => each.startsWith(`${value} `))).toBe(false)
      }
    }),
    { numRuns: 300 },
  )
})

it('values expire at their own instants, whichever others left before', async () => {
  // Few values never take a place that is earlier than where they were.
  const values = array(record({ lifetime: nat(20), priority: nat(9) }), {
    minLength: 20,
    maxLength: 40,
    size: 'max',
  })
  await assert(
    property(values, nat(20), (offers, deliveries) => {
      const { clock, queue, discards } = expiringQueue({
        order: { priority: (value) => Number(value.split(' ')[0]) },
      })
      const left = new Map<string, number>()
      for (const [id, { lifetime, priority }] of offers.entries()) {
        const value = `${priority} ${id}`
        queue.tryEnqueue(value, { item: { lifetime: seconds(lifetime + 1) } })
        left.set(value, lifetime + 1)
      }
      for (let count = 0; count < deliveries; count++) {
        const result = queue.tryDequeue()
        if (result.kind === 'item') left.delete(result.value)
      }
      for (let now = 1; now <= 21; now++) {
        discards.length = 0
        clock.advanceBy(seconds(1))
        const due = [...left].filter(([, end]) => end === now)
        expect(discards).toEqual(due.map(([value]) => `${value} expired`))
      }
      expect(clock.pendingTimerCount).toBe(0)
    }),
    { numRuns: 300 },
  )
})
