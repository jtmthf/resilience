import { array, assert, constant, integer, nat, oneof, option, property, record } from 'fast-check'
import { expect, it } from '@fixture/test-runner'
import type { Permit } from '@resiliencejs/sync'
import { DeadlineExceededError } from '@resiliencejs/cancellation'
import { Duration } from '@resiliencejs/time'
import { Gate, type AdmissionResult, type GateEvent, type MaxWaiting } from '../src/index.js'
import { lateScope } from './late-clock.js'

const keys = [0, 1, 2, 3]
const weight = integer({ min: 1, max: 5 })
/** Whether a request can wait, or passes a `maxWait` of zero. */
const waits = oneof(
  { weight: 5, arbitrary: constant(true) },
  { weight: 1, arbitrary: constant(false) },
)
const action = oneof(
  { weight: 6, arbitrary: record({ type: constant('acquire'), key: nat(3), weight, waits }) },
  { weight: 2, arbitrary: record({ type: constant('tryAcquire'), weight }) },
  { weight: 2, arbitrary: record({ type: constant('cancel'), key: nat(3) }) },
  { weight: 2, arbitrary: record({ type: constant('elapse'), key: nat(3) }) },
  { weight: 5, arbitrary: record({ type: constant('release'), index: nat(9) }) },
  { weight: 5, arbitrary: record({ type: constant('microtask') }) },
  { weight: 1, arbitrary: record({ type: constant('close') }) },
)
const scenario = record({
  concurrency: integer({ min: 1, max: 4 }),
  maxCount: option(nat(3), { nil: undefined }),
  maxWeight: option(nat(6), { nil: undefined }),
  actions: array(action, { minLength: 5, maxLength: 60 }),
})

interface Expected {
  readonly key: number
  readonly weight: number
  state: 'waiting' | 'reserved' | 'owned' | 'ended'
  outcome: string
}

interface Arrival {
  readonly key: number
  readonly weight: number
  readonly waits: boolean
}

interface Bounds {
  readonly concurrency: number
  readonly maxCount: number
  readonly maxWeight: number
}

/** The rules of models/gate/Gate.tla and the precedence of reasons, without regard for efficiency. */
class GateRules {
  readonly requests: Expected[] = []
  readonly #bounds: Bounds
  readonly #late = new Set<number>()
  closed = false

  constructor(bounds: Bounds) {
    this.#bounds = bounds
  }

  #in(...states: Expected['state'][]): Expected[] {
    return this.requests.filter(({ state }) => states.includes(state))
  }

  #total(requests: readonly Expected[]): number {
    return requests.reduce((total, each) => total + each.weight, 0)
  }

  get snapshot() {
    const active = this.#in('reserved', 'owned')
    const waiting = this.#in('waiting')
    const { concurrency } = this.#bounds
    return {
      concurrency,
      available: concurrency - this.#total(active),
      active: active.length,
      activeWeight: this.#total(active),
      waiting: waiting.length,
      waitingWeight: this.#total(waiting),
      closed: this.closed,
    }
  }

  #add(key: number, each: { weight: number; state: Expected['state']; outcome: string }): string {
    this.requests.push({ key, ...each })
    return each.outcome
  }

  /** What the gate decides without waiting, if it can. */
  #decide(requested: number): string | undefined {
    const { concurrency } = this.#bounds
    if (this.closed) return 'closed'
    if (requested > concurrency) return 'weight-exceeded'
    const { available, waiting } = this.snapshot
    return waiting === 0 && requested <= available ? 'admitted' : undefined
  }

  acquire({ key, weight: requested, waits: canWait }: Arrival): void {
    // Following an overdue scope interrupts the request.
    if (this.#late.has(key)) this.interrupt(key, 'expired')
    const interruption = this.interrupted.get(key)
    const { maxCount, maxWeight } = this.#bounds
    const { waiting, waitingWeight } = this.snapshot
    const refusal = () => {
      if (!canWait) return 'wait-expired'
      if (maxCount === 0 || maxWeight === 0) return 'capacity'
      if (waiting >= maxCount) return 'queue-full count'
      return waitingWeight + requested > maxWeight ? 'queue-full weight' : 'pending'
    }
    const outcome = interruption ?? this.#decide(requested) ?? refusal()
    const states: Record<string, Expected['state']> = { admitted: 'owned', pending: 'waiting' }
    this.#add(key, { weight: requested, state: states[outcome] ?? 'ended', outcome })
  }

  tryAcquire(requested: number): string {
    const outcome = this.#decide(requested) ?? 'capacity'
    const state = outcome === 'admitted' ? 'owned' : 'ended'
    return this.#add(-1, { weight: requested, state, outcome })
  }

  readonly interrupted = new Map<number, string>()

  interrupt(key: number, outcome: string): void {
    this.#late.delete(key)
    if (this.interrupted.has(key)) return
    this.interrupted.set(key, outcome)
    for (const request of this.#in('waiting', 'reserved')) {
      if (request.key !== key) continue
      request.state = 'ended'
      request.outcome = outcome
      // Each interruption is its own transition, so the line is reconsidered between them.
      this.#select()
    }
  }

  cancel(key: number): void {
    this.interrupt(key, this.#late.has(key) ? 'expired' : 'cancel')
  }

  elapse(key: number): void {
    if (!this.interrupted.has(key)) this.#late.add(key)
  }

  release(request: Expected): void {
    request.state = 'ended'
    this.#select()
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    for (const { key } of this.#in('waiting', 'reserved')) {
      if (this.#late.has(key)) this.interrupt(key, 'expired')
    }
    for (const request of this.#in('waiting', 'reserved')) {
      request.state = 'ended'
      request.outcome = 'closed'
    }
  }

  /** What was selected is admitted in the next microtask, unless its time has run out. */
  admit(): void {
    for (const request of this.#in('reserved')) {
      if (request.state !== 'reserved') continue
      if (this.#late.has(request.key)) {
        this.interrupt(request.key, 'expired')
        continue
      }
      request.state = 'owned'
      request.outcome = 'admitted'
    }
  }

  #select(): void {
    if (this.closed) return
    for (const request of this.#in('waiting')) {
      if (request.weight > this.snapshot.available) return
      request.state = 'reserved'
    }
  }
}

function describeResult(result: AdmissionResult): string {
  if (result.kind === 'admitted') return 'admitted'
  const { reason } = result
  return reason.kind === 'queue-full' ? `${reason.kind} ${reason.limit}` : reason.kind
}

it('follows the checked model for every request, in any microtask', async () => {
  const reached = new Set<string>()
  await assert(
    property(scenario, async ({ concurrency, maxCount, maxWeight, actions }) => {
      const events: GateEvent[] = []
      let maxWaiting: MaxWaiting | undefined
      if (maxCount !== undefined) maxWaiting = { count: maxCount, weight: maxWeight }
      else if (maxWeight !== undefined) maxWaiting = { weight: maxWeight }
      const gate = new Gate({
        concurrency,
        maxWaiting,
        onEvent: (event) => events.push(event),
      })
      const rules = new GateRules({
        concurrency,
        maxCount: maxCount ?? Infinity,
        maxWeight: maxWeight ?? Infinity,
      })
      const sources = keys.map(() => lateScope())
      const sourceOf = (key: number) => {
        const source = sources[key]
        if (source === undefined) throw new Error('Expected a source for every key')
        return source
      }
      const outcomes = new Map<Expected, string>()
      const held: { readonly permit: Permit; readonly request: Expected }[] = []
      const settle = (request: Expected, result: AdmissionResult) => {
        outcomes.set(request, describeResult(result))
        if (result.kind === 'admitted') held.push({ permit: result.permit, request })
      }
      const latest = () => {
        const request = rules.requests.at(-1)
        if (request === undefined) throw new Error('Expected a request')
        return request
      }
      const release = (index: number) => {
        const [owner] = held.splice(index, 1)
        if (owner === undefined) return
        expect([owner.permit.release(), owner.permit.release()]).toEqual([true, false])
        rules.release(owner.request)
      }

      for (const step of actions) {
        if (step.type === 'acquire') {
          const { key } = step
          const admission = gate.acquire({
            scope: sourceOf(key).scope,
            weight: step.weight,
            maxWait: step.waits ? undefined : Duration.zero,
          })
          rules.acquire(step)
          const request = latest()
          admission.then(
            (result) => settle(request, result),
            (reason: unknown) =>
              outcomes.set(
                request,
                reason instanceof DeadlineExceededError ? 'expired' : String(reason),
              ),
          )
        } else if (step.type === 'tryAcquire') {
          const result = gate.tryAcquire({ weight: step.weight })
          expect(describeResult(result)).toBe(rules.tryAcquire(step.weight))
          settle(latest(), result)
        } else if (step.type === 'cancel') {
          sourceOf(step.key).scope.cancel('cancel')
          rules.cancel(step.key)
        } else if (step.type === 'elapse') {
          sourceOf(step.key).expire()
          rules.elapse(step.key)
        } else if (step.type === 'release') {
          if (held.length > 0) release(step.index % held.length)
        } else if (step.type === 'close') {
          gate.close()
          rules.close()
        } else {
          // Not in a function, because awaiting its result would take another turn.
          await Promise.resolve()
          rules.admit()
        }
        expect(gate.snapshot()).toEqual(rules.snapshot)
      }

      // Every wait ends once owners release, with nothing left in use.
      let ended = false
      for (let round = 0; !ended && round <= actions.length; round++) {
        // One full round after that is enough to notice anything that is still to come.
        ended = rules.snapshot.active + rules.snapshot.waiting === 0
        for (let turn = 0; turn < 3; turn++) {
          await Promise.resolve()
          rules.admit()
        }
        while (held.length > 0) release(0)
        expect(gate.snapshot()).toEqual(rules.snapshot)
      }
      expect(gate.snapshot()).toMatchObject({ active: 0, waiting: 0, available: concurrency })
      const expected = rules.requests.map(({ outcome }) => outcome)
      expect(rules.requests.map((request) => outcomes.get(request))).toEqual(expected)
      for (const outcome of expected) reached.add(outcome)

      const count = (type: GateEvent['type']) =>
        events.filter((event) => event.type === type).length
      const admitted = expected.filter((outcome) => outcome === 'admitted').length
      expect([count('request.admitted'), count('permit.released')]).toEqual([admitted, admitted])
    }),
    { numRuns: 1_000 },
  )
  expect([...reached].toSorted()).toEqual([
    'admitted',
    'cancel',
    'capacity',
    'closed',
    'expired',
    'queue-full count',
    'queue-full weight',
    'wait-expired',
    'weight-exceeded',
  ])
})
