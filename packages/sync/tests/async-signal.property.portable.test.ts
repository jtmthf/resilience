import { array, assert, constantFrom, nat, oneof, property, record } from 'fast-check'
import { describe, expect, it } from '@fixture/test-runner'
import { createCancellationScope, DeadlineExceededError } from '@resiliencejs/cancellation'
import { Deadline, Duration } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'
import { AsyncSignal, ClosedError } from '../src/index.js'

const action = oneof(
  { weight: 4, arbitrary: record({ type: constantFrom('wait', 'abort', 'cancel'), key: nat(3) }) },
  { weight: 3, arbitrary: record({ type: constantFrom('set', 'reset') }) },
  { weight: 1, arbitrary: record({ type: constantFrom('close') }) },
)

/** What a wait on one signal and scope pair is expected to report. */
interface Expected {
  readonly key: number
  outcome: string
}

describe('AsyncSignal properties', () => {
  it('ends every wait with the first of a set, a closure and its own interruptions', async () => {
    await assert(
      property(array(action, { maxLength: 40 }), async (actions) => {
        const ready = new AsyncSignal()
        const sources = Array.from({ length: 4 }, () => ({
          controller: new AbortController(),
          scope: createCancellationScope(),
        }))
        const interrupted = new Map<number, string>()
        const expected: Expected[] = []
        const actual: Promise<string>[] = []
        let state = 'pending'
        const settle = (outcome: string, key?: number) => {
          for (const wait of expected) {
            if (wait.outcome === 'pending' && (key === undefined || wait.key === key)) {
              wait.outcome = outcome
            }
          }
        }

        for (const step of actions) {
          if ('key' in step) {
            const { type, key } = step
            const source = sources[key]
            if (source === undefined) throw new Error('Expected a source for every key')
            if (type === 'wait') {
              const { controller, scope } = source
              const wait = ready.wait({ signal: controller.signal, scope })
              expected.push({ key, outcome: interrupted.get(key) ?? state })
              actual.push(
                wait.then(
                  () => 'ready',
                  (reason: unknown) => (reason instanceof ClosedError ? 'closed' : String(reason)),
                ),
              )
              continue
            }
            if (type === 'abort') source.controller.abort('abort')
            else source.scope.cancel('cancel')
            settle(type, key)
            // A wait that starts after both reports the scope.
            if (type === 'cancel' || !interrupted.has(key)) interrupted.set(key, type)
          } else if (step.type === 'close') {
            ready.close()
            settle('closed')
            state = 'closed'
          } else {
            ready[step.type === 'set' ? 'set' : 'reset']()
            if (state === 'closed') continue
            if (step.type === 'set') settle('ready')
            state = step.type === 'set' ? 'ready' : 'pending'
          }
        }

        // Closing ends whatever is left, which also proves that it was still pending.
        ready.close()
        settle('closed')
        expect(await Promise.all(actual)).toEqual(expected.map(({ outcome }) => outcome))
      }),
    )
  })
})

const second = Duration.seconds(1)
const keys = [0, 1, 2, 3]
/** Expiry of these scopes sets the signal again from an abort listener. */
const reentrant = new Set([2, 3])

const autoResetAction = oneof(
  { weight: 5, arbitrary: record({ type: constantFrom('wait'), key: nat(3) }) },
  {
    weight: 3,
    arbitrary: record({ type: constantFrom('abort', 'cancel', 'elapse'), key: nat(3) }),
  },
  { weight: 5, arbitrary: record({ type: constantFrom('set', 'resume') }) },
  { weight: 1, arbitrary: record({ type: constantFrom('reset', 'close') }) },
)

/** The rules of models/signal/AutoReset.tla, with a list for the queue. */
class AutoResetRules {
  readonly waits: Expected[] = []
  readonly #aborted = new Set<number>()
  readonly #ended = new Map<number, string>()
  readonly #overdue = new Set<number>()
  #state: 'unset' | 'set' | 'closed' = 'unset'

  get #queue(): Expected[] {
    return this.waits.filter(({ outcome }) => outcome === 'pending')
  }

  #interrupt(key: number, outcome: string): void {
    for (const wait of this.#queue) if (wait.key === key) wait.outcome = outcome
  }

  /** Enforces a deadline that has passed, as reading its scope does. */
  #enforce(key: number): void {
    if (!this.#overdue.delete(key)) return
    this.#ended.set(key, 'expired')
    this.#interrupt(key, 'expired')
    if (reentrant.has(key)) this.set()
  }

  wait(key: number): void {
    this.#enforce(key)
    const wait = { key, outcome: 'pending' }
    const interrupted = this.#ended.get(key) ?? (this.#aborted.has(key) ? 'abort' : undefined)
    if (interrupted !== undefined) wait.outcome = interrupted
    else if (this.#state === 'closed') wait.outcome = 'closed'
    else if (this.#state === 'set') {
      this.#state = 'unset'
      wait.outcome = 'ready'
    }
    this.waits.push(wait)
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

  set(): void {
    for (let [next] = this.#queue; next !== undefined; [next] = this.#queue) {
      if (!this.#overdue.has(next.key)) {
        next.outcome = 'ready'
        return
      }
      this.#enforce(next.key)
    }
    if (this.#state !== 'closed') this.#state = 'set'
  }

  reset(): void {
    if (this.#state === 'set') this.#state = 'unset'
  }

  close(): void {
    for (const wait of this.waits) if (wait.outcome === 'pending') this.#enforce(wait.key)
    for (const wait of this.#queue) wait.outcome = 'closed'
    this.#state = 'closed'
  }
}

describe('AsyncSignal properties with automatic reset', () => {
  it('gives each indication to the oldest uninterrupted wait or remembers one', async () => {
    await assert(
      property(array(autoResetAction, { maxLength: 40 }), async (actions) => {
        const ready = new AsyncSignal({ autoReset: true })
        const rules = new AutoResetRules()
        const sources = keys.map((key) => {
          const clock = createVirtualClock()
          // Timers never fire, so only reading the scope reveals an expiry.
          const time = {
            monotonicNow: () => clock.monotonicNow(),
            schedule: () => ({ cancel() {} }),
          }
          const scope = createCancellationScope({ deadline: Deadline.after(second, time), time })
          scope.signal.addEventListener('abort', () => {
            if (reentrant.has(key) && scope.cancellation?.source === 'deadline') ready.set()
          })
          return { clock, controller: new AbortController(), scope }
        })
        const actual: Promise<string>[] = []

        for (const step of actions) {
          if (!('key' in step)) {
            if (step.type === 'resume') await Promise.resolve()
            else {
              ready[step.type]()
              rules[step.type]()
            }
            continue
          }
          const { type, key } = step
          const source = sources[key]
          if (source === undefined) throw new Error('Expected a source for every key')
          const { clock, controller, scope } = source
          rules[type](key)
          if (type === 'abort') controller.abort('abort')
          else if (type === 'cancel') scope.cancel('cancel')
          else if (type === 'elapse') clock.advanceBy(second)
          else {
            const wait = ready.wait({ signal: controller.signal, scope })
            actual.push(
              wait.then(
                () => 'ready',
                (reason: unknown) => {
                  if (reason instanceof ClosedError) return 'closed'
                  return reason instanceof DeadlineExceededError ? 'expired' : String(reason)
                },
              ),
            )
          }
        }

        // Closing ends whatever is left, which also proves that it was still pending.
        ready.close()
        rules.close()
        expect(await Promise.all(actual)).toEqual(rules.waits.map(({ outcome }) => outcome))
      }),
      { numRuns: 500 },
    )
  })
})
