import { array, assert, constantFrom, integer, nat, oneof, property, record } from 'fast-check'
import { expect, it } from '@fixture/test-runner'
import { DeadlineExceededError } from '@resiliencejs/cancellation'
import { Barrier, BrokenBarrierError, ClosedError } from '../src/index.js'
import { lateScope } from './late-clock.js'

const keys = [0, 1, 2, 3, 4]
/** What the abort listener of an expired scope does to the barrier. */
const reactions = new Map<number, 'join' | 'reset' | 'close'>([
  [2, 'join'],
  [3, 'reset'],
  [4, 'close'],
])

const action = oneof(
  { weight: 6, arbitrary: record({ type: constantFrom('arrive'), key: nat(4) }) },
  { weight: 3, arbitrary: record({ type: constantFrom('cancel', 'elapse'), key: nat(4) }) },
  { weight: 5, arbitrary: record({ type: constantFrom('join', 'reset', 'resume') }) },
  { weight: 1, arbitrary: record({ type: constantFrom('close') }) },
)

interface Expected {
  /** The scope that can interrupt it, if any. */
  readonly key: number | undefined
  outcome: string
}

/** The rules of models/barrier/Barrier.tla. */
class BarrierRules {
  readonly arrivals: Expected[] = []
  completed = 0
  readonly #size: number
  readonly #interrupted = new Map<number, string>()
  readonly #overdue = new Set<number>()
  #round: Expected[] = []
  /** What broke the current round. */
  #cause: string | undefined
  #closed = false

  constructor(size: number) {
    this.#size = size
  }

  get broken(): boolean {
    return this.#cause !== undefined && !this.#closed
  }

  #isOpen(round: Expected[]): boolean {
    return this.#round === round && this.#cause === undefined && !this.#closed
  }

  #open(): void {
    this.#round = []
    this.#cause = undefined
  }

  #interrupt(key: number, reason: string): void {
    this.#interrupted.set(key, reason)
    const pending = this.arrivals.filter((each) => each.key === key && each.outcome === 'pending')
    for (const arrival of pending) arrival.outcome = reason
    const round = this.#round
    if (this.#isOpen(round) && pending.some((each) => round.includes(each))) this.#break(reason)
  }

  /** Enforces a deadline that has passed, as reading its scope does. */
  #enforce(key: number | undefined): void {
    if (key === undefined || !this.#overdue.delete(key)) return
    this.#interrupt(key, 'expired')
    const reaction = reactions.get(key)
    if (reaction !== undefined) this[reaction]()
  }

  #enforceAll(round: Expected[]): void {
    for (const arrival of round) if (arrival.outcome === 'pending') this.#enforce(arrival.key)
  }

  #end(round: Expected[], outcome: string): void {
    for (const arrival of round) if (arrival.outcome === 'pending') arrival.outcome = outcome
  }

  #break(cause: string): void {
    const round = this.#round
    this.#cause = cause
    this.#enforceAll(round)
    this.#end(round, `broken by ${cause}`)
  }

  arrive(key: number | undefined): void {
    const round = this.#round
    const arrival: Expected = { key, outcome: 'pending' }
    // An arrival takes its place before its listeners make others.
    this.arrivals.push(arrival)
    this.#enforce(key)
    const reason = key === undefined ? undefined : this.#interrupted.get(key)
    if (reason !== undefined) {
      arrival.outcome = reason
      if (this.#isOpen(round)) this.#break(reason)
    } else if (this.#closed) arrival.outcome = 'closed'
    else if (this.#cause !== undefined) arrival.outcome = `broken by ${this.#cause}`
    else {
      round.push(arrival)
      if (round.length < this.#size) return
      this.#enforceAll(round.slice(0, -1))
      if (!this.#isOpen(round)) return
      this.#open()
      this.#end(round, 'released')
      this.completed++
    }
  }

  join(): void {
    this.arrive(undefined)
  }

  elapse(key: number): void {
    if (!this.#interrupted.has(key)) this.#overdue.add(key)
  }

  cancel(key: number): void {
    this.#enforce(key)
    if (!this.#interrupted.has(key)) this.#interrupt(key, 'cancel')
  }

  reset(): void {
    const round = this.#round
    if (this.#isOpen(round) && round.length > 0) {
      this.#enforceAll(round)
      if (this.#isOpen(round)) this.#break('reset')
    }
    // A listener can already have opened, and broken, a later round.
    if (this.#round === round && this.broken) this.#open()
  }

  close(): void {
    if (this.#isOpen(this.#round)) this.#enforceAll(this.#round)
    const round = this.#round
    const open = this.#isOpen(round)
    this.#closed = true
    if (!open) return
    this.#enforceAll(round)
    this.#end(round, 'closed')
  }
}

function describeReason(reason: unknown): string {
  if (reason instanceof ClosedError) return 'closed'
  if (reason instanceof DeadlineExceededError) return 'expired'
  if (!(reason instanceof BrokenBarrierError)) return String(reason)
  return `broken by ${reason.cause === undefined ? 'reset' : describeReason(reason.cause)}`
}

it('releases or fails the participants of each round together', async () => {
  let completed = 0
  await assert(
    property(integer({ min: 1, max: 4 }), array(action, { maxLength: 40 }), async (size, steps) => {
      const barrier = new Barrier(size)
      const rules = new BarrierRules(size)
      const actual: Promise<string>[] = []
      const arrive = (options?: Parameters<Barrier['arriveAndWait']>[0]) => {
        const index = actual.length
        // Listeners can arrive before this call returns, so keep its place.
        const { promise, resolve } = Promise.withResolvers<string>()
        actual[index] = promise
        barrier.arriveAndWait(options).then(
          () => resolve('released'),
          (reason: unknown) => resolve(describeReason(reason)),
        )
      }
      const barrierActions = {
        join: () => arrive(),
        reset: () => barrier.reset(),
        close: () => barrier.close(),
      }
      const sources = keys.map((key) => {
        const { scope, expire } = lateScope()
        scope.signal.addEventListener('abort', () => {
          const reaction = reactions.get(key)
          if (reaction !== undefined && scope.cancellation?.source === 'deadline')
            barrierActions[reaction]()
        })
        return { scope, expire }
      })

      for (const step of steps) {
        if ('key' in step) {
          const { type, key } = step
          const source = sources[key]
          if (source === undefined) throw new Error('Expected a source for every key')
          rules[type](key)
          if (type === 'cancel') source.scope.cancel('cancel')
          else if (type === 'elapse') source.expire()
          else arrive({ scope: source.scope })
        } else if (step.type === 'resume') await Promise.resolve()
        else {
          barrierActions[step.type]()
          rules[step.type]()
        }
        expect(barrier.broken).toBe(rules.broken)
      }

      // Closing ends whatever is left, which also proves that it was still pending.
      barrier.close()
      rules.close()
      expect(await Promise.all(actual)).toEqual(rules.arrivals.map(({ outcome }) => outcome))
      completed += rules.completed
    }),
    { numRuns: 500 },
  )
  expect(completed).toBeGreaterThan(0)
})
