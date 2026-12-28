import { array, assert, constantFrom, nat, oneof, property, record } from 'fast-check'
import { expect, it } from '@fixture/test-runner'
import { createCancellationScope, DeadlineExceededError } from '@resiliencejs/cancellation'
import { Deadline } from '@resiliencejs/time'
import { ClosedError, CountdownLatch } from '../src/index.js'
import { lateClock, second } from './late-clock.js'

const keys = [0, 1, 2, 3]
/** What the abort listener of an expired scope does to the latch. */
const reactions = new Map<number, 'countDown' | 'close'>([
  [2, 'countDown'],
  [3, 'close'],
])

const action = oneof(
  { weight: 5, arbitrary: record({ type: constantFrom('wait'), key: nat(3) }) },
  { weight: 3, arbitrary: record({ type: constantFrom('cancel', 'elapse'), key: nat(3) }) },
  { weight: 4, arbitrary: record({ type: constantFrom('countDown', 'resume') }) },
  { weight: 1, arbitrary: record({ type: constantFrom('close') }) },
)

interface Expected {
  readonly key: number
  outcome: string
}

/** The rules of models/latch/Latch.tla. */
class LatchRules {
  readonly waits: Expected[] = []
  readonly #interrupted = new Map<number, string>()
  readonly #overdue = new Set<number>()
  #phase: 'counting' | 'ending' | 'opened' | 'closed' = 'counting'
  count: number
  accepted = 0

  constructor(total: number) {
    this.count = total
    if (total === 0) this.#phase = 'opened'
  }

  #interrupt(key: number, outcome: string): void {
    this.#interrupted.set(key, outcome)
    for (const wait of this.waits) {
      if (wait.key === key && wait.outcome === 'pending') wait.outcome = outcome
    }
  }

  /** Enforces a deadline that has passed, as reading its scope does. */
  #enforce(key: number): void {
    if (!this.#overdue.delete(key)) return
    this.#interrupt(key, 'expired')
    const reaction = reactions.get(key)
    if (reaction !== undefined) this[reaction]()
  }

  #finish(outcome: 'opened' | 'closed'): void {
    this.#phase = 'ending'
    for (const wait of this.waits) if (wait.outcome === 'pending') this.#enforce(wait.key)
    for (const wait of this.waits) if (wait.outcome === 'pending') wait.outcome = outcome
    this.#phase = outcome
  }

  wait(key: number): void {
    this.#enforce(key)
    const settled = this.#phase === 'opened' || this.#phase === 'closed' ? this.#phase : 'pending'
    this.waits.push({ key, outcome: this.#interrupted.get(key) ?? settled })
  }

  elapse(key: number): void {
    if (!this.#interrupted.has(key)) this.#overdue.add(key)
  }

  cancel(key: number): void {
    this.#enforce(key)
    if (!this.#interrupted.has(key)) this.#interrupt(key, 'cancel')
  }

  countDown(): void {
    if (this.#phase !== 'counting') return
    this.accepted++
    this.count--
    if (this.count === 0) this.#finish('opened')
  }

  close(): void {
    if (this.#phase === 'counting') this.#finish('closed')
  }
}

it('counts each report once and ends every wait by its opening, closure or own interruption', async () => {
  await assert(
    property(nat(4), array(action, { maxLength: 40 }), async (total, actions) => {
      const latch = new CountdownLatch(total)
      const rules = new LatchRules(total)
      let accepted = 0
      const use = {
        countDown: () => {
          if (latch.countDown()) accepted++
        },
        close: () => latch.close(),
      }
      const sources = keys.map((key) => {
        const { time, advance } = lateClock()
        const scope = createCancellationScope({ deadline: Deadline.after(second, time), time })
        scope.signal.addEventListener('abort', () => {
          const reaction = reactions.get(key)
          if (reaction !== undefined && scope.cancellation?.source === 'deadline') use[reaction]()
        })
        return { scope, advance }
      })
      const actual: Promise<string>[] = []
      const expectSameCount = () => {
        expect([latch.remaining, accepted]).toEqual([rules.count, rules.accepted])
        expect(accepted + latch.remaining).toBe(total)
      }

      for (const step of actions) {
        if ('key' in step) {
          const { type, key } = step
          const source = sources[key]
          if (source === undefined) throw new Error('Expected a source for every key')
          rules[type](key)
          if (type === 'cancel') source.scope.cancel('cancel')
          else if (type === 'elapse') source.advance()
          else {
            actual.push(
              latch.wait({ scope: source.scope }).then(
                () => 'opened',
                (reason: unknown) => {
                  if (reason instanceof ClosedError) return 'closed'
                  return reason instanceof DeadlineExceededError ? 'expired' : String(reason)
                },
              ),
            )
          }
        } else if (step.type === 'resume') await Promise.resolve()
        else {
          use[step.type]()
          rules[step.type]()
        }
        expectSameCount()
      }

      // Closing ends whatever is left, which also proves that it was still pending.
      latch.close()
      rules.close()
      expectSameCount()
      expect(await Promise.all(actual)).toEqual(rules.waits.map(({ outcome }) => outcome))
    }),
    { numRuns: 500 },
  )
})
