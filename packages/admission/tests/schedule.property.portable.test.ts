import { array, assert, property, constantFrom, nat, record } from 'fast-check'
import { ClosedError } from '@resiliencejs/sync'
import { Duration, MonotonicInstant } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'
import { expect, it } from '@fixture/test-runner'
import { Queue, type SchedulerView, type ScheduleDecision } from '../src/index.js'

/** `broken` jobs make every decision fail, and `fragile` ones those from when they are ready. */
type Kind = 'sound' | 'broken' | 'fragile'

interface Job {
  readonly id: number
  readonly delay: number
  readonly kind: Kind
}

const failure = new Error('undecided')

/** Selects the oldest job that is ready. */
function schedule({ eligible, now }: SchedulerView<Job>): ScheduleDecision<Job> {
  const timed = eligible.map((entry) => ({
    entry,
    at: entry.enqueuedAt.add(Duration.seconds(entry.value.delay)),
  }))
  const isDue = ({ at }: (typeof timed)[number]) => MonotonicInstant.compare(at, now) <= 0
  for (const each of timed) {
    const { kind } = each.entry.value
    if (kind === 'broken' || (kind === 'fragile' && isDue(each))) throw failure
  }
  const due = timed.find(isDue)
  if (due !== undefined) return { kind: 'select', entry: due.entry }
  const [next] = timed.toSorted((left, right) => MonotonicInstant.compare(left.at, right.at))
  return next === undefined ? { kind: 'wait' } : { kind: 'wake', at: next.at }
}

interface Call {
  outcome: string
  readonly job?: Job
}

/** What callers are promised, with lists and seconds in place of cached decisions and timers. */
class Rules {
  readonly consumers: Call[] = []
  readonly producers: Call[] = []
  buffer: { readonly job: Job; readonly ready: number }[] = []
  now = 0
  closed = false
  failed = false
  readonly #capacity: number

  constructor(capacity: number) {
    this.#capacity = capacity
  }

  #choose(buffer = this.buffer): Job | 'fail' | undefined {
    const due = buffer.filter(({ ready }) => ready <= this.now)
    if (buffer.some(({ job }) => job.kind === 'broken')) return 'fail'
    if (due.some(({ job }) => job.kind === 'fragile')) return 'fail'
    return due[0]?.job
  }

  static pending = (calls: readonly Call[]) => calls.filter(({ outcome }) => outcome === 'pending')

  /** Accepts the job, unless a consumer waits for a decision that fails with it. */
  #accept(job: Job): string {
    const buffer = [...this.buffer, { job, ready: this.now + job.delay }]
    if (Rules.pending(this.consumers).length > 0 && this.#choose(buffer) === 'fail') return 'failed'
    this.buffer = buffer
    return 'accepted'
  }

  #take(job: Job): string {
    this.buffer = this.buffer.filter((each) => each.job !== job)
    return `item ${job.id}`
  }

  settle(): void {
    for (;;) {
      const [consumer] = Rules.pending(this.consumers)
      const [producer] = Rules.pending(this.producers)
      const chosen = consumer === undefined ? undefined : this.#choose()
      if (consumer && chosen === 'fail') {
        this.failed = true
        for (const call of [...this.consumers, ...this.producers]) {
          if (call.outcome === 'pending') call.outcome = 'failed'
        }
      } else if (consumer && chosen !== undefined && chosen !== 'fail') {
        consumer.outcome = this.#take(chosen)
      } else if (consumer && this.closed && this.buffer.length === 0) consumer.outcome = 'closed'
      else if (producer?.job && this.buffer.length < this.#capacity) {
        producer.outcome = this.#accept(producer.job)
      } else return
    }
  }

  enqueue(job: Job): Call {
    const waits = Rules.pending(this.producers).length > 0 || this.buffer.length >= this.#capacity
    const call = { job, outcome: 'pending' }
    if (this.closed) call.outcome = 'closed'
    else if (this.failed) call.outcome = 'failed'
    else if (!waits) call.outcome = this.#accept(job)
    this.producers.push(call)
    this.settle()
    return call
  }

  dequeue(): Call {
    const alone = Rules.pending(this.consumers).length === 0 && this.buffer.length > 0
    const chosen = alone ? this.#choose() : undefined
    const call = { outcome: 'pending' }
    if (this.failed || chosen === 'fail') call.outcome = 'failed'
    else if (chosen !== undefined) call.outcome = this.#take(chosen)
    this.consumers.push(call)
    this.settle()
    return call
  }

  interrupt(call: Call | undefined): void {
    if (call?.outcome === 'pending') call.outcome = 'interrupted'
    this.settle()
  }

  close(): void {
    this.closed = true
    for (const call of Rules.pending(this.producers)) call.outcome = 'closed'
    this.settle()
  }
}

const action = record({
  type: constantFrom('enqueue', 'enqueue', 'dequeue', 'dequeue', 'elapse', 'abort', 'close'),
  delay: nat(3),
  kind: constantFrom<Kind[]>('sound', 'sound', 'sound', 'sound', 'broken', 'fragile'),
  index: nat(8),
})

const outcomeOf = (error: unknown) => {
  if (error === failure) return 'failed'
  if (error === 'stopped') return 'interrupted'
  return ClosedError.is(error) ? 'closed' : String(error)
}

it('a scheduled queue agrees with its rules after every action', async () => {
  const reached = new Set<string>()
  await assert(
    property(array(action, { minLength: 1, maxLength: 30 }), async (actions) => {
      const clock = createVirtualClock()
      const rules = new Rules(2)
      const queue = new Queue<Job>({
        capacity: { count: 2 },
        waiters: { producers: 30 },
        order: { schedule },
        time: clock,
      })
      const calls: { readonly controller: AbortController; readonly settled: Promise<string> }[] =
        []
      const expected: Call[] = []
      for (const [id, { type, delay, kind, index }] of actions.entries()) {
        const controller = new AbortController()
        const { signal } = controller
        if (type === 'enqueue') {
          const job = { id, delay, kind }
          const settled = queue
            .enqueue(job, { signal })
            .then(({ kind: result }) => result, outcomeOf)
          calls.push({ controller, settled })
          expected.push(rules.enqueue(job))
        } else if (type === 'dequeue') {
          const settled = queue
            .dequeue({ signal })
            .then(({ value }) => `item ${value.id}`, outcomeOf)
          calls.push({ controller, settled })
          expected.push(rules.dequeue())
        } else if (type === 'elapse') {
          clock.advanceBy(Duration.seconds(1))
          rules.now++
          rules.settle()
        } else if (type === 'abort') {
          calls[index]?.controller.abort('stopped')
          rules.interrupt(expected[index])
        } else {
          queue.close()
          rules.close()
        }
        const waitingConsumers = Rules.pending(rules.consumers).length
        expect(queue.snapshot()).toEqual({
          buffered: rules.buffer.length,
          bufferedWeight: rules.buffer.length,
          waitingProducers: Rules.pending(rules.producers).length,
          waitingConsumers,
          closed: rules.closed,
          failed: rules.failed,
          activeGroups: 0,
          waitingForReadiness: 0,
          intakePaused: false,
        })
        // A timer runs only for a consumer that waits for a job.
        const isAwaited = waitingConsumers > 0 && rules.buffer.length > 0
        expect(clock.pendingTimerCount).toBe(isAwaited ? 1 : 0)
      }
      queue.dispose()
      for (const call of expected) if (call.outcome === 'pending') call.outcome = 'closed'
      for (const { outcome } of expected) reached.add(outcome.split(' ')[0] ?? '')
      if (rules.failed) reached.add('failed for good')
      const outcomes = await Promise.all(calls.map(({ settled }) => settled))
      expect(outcomes).toEqual(expected.map(({ outcome }) => outcome))
    }),
    { numRuns: 500 },
  )
  expect([...reached].toSorted()).toEqual(
    ['accepted', 'closed', 'failed', 'failed for good', 'interrupted', 'item'].toSorted(),
  )
})
