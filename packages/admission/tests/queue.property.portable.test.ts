import { array, assert, constantFrom, nat, oneof, property, record } from 'fast-check'
import { createCancellationScope, DeadlineExceededError } from '@resiliencejs/cancellation'
import { Deadline, Duration } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'
import { describe, expect, it } from '@fixture/test-runner'
import { Queue, type DequeueResult } from '../src/index.js'

const second = Duration.seconds(1)
const keys = [0, 1, 2, 3]
/** Expiry of these scopes enqueues a value and tries to take one from an abort listener. */
const reentrant = new Set([2, 3])

const action = oneof(
  { weight: 5, arbitrary: record({ type: constantFrom('dequeue'), key: nat(3) }) },
  {
    weight: 3,
    arbitrary: record({ type: constantFrom('abort', 'cancel', 'elapse'), key: nat(3) }),
  },
  { weight: 5, arbitrary: record({ type: constantFrom('enqueue', 'tryDequeue', 'resume') }) },
)

const describeResult = (result: DequeueResult<number>) =>
  result.kind === 'item' ? `item ${result.value}` : 'empty'

/** The rules of models/queue/Fifo.tla, with lists for both queues. Values are numbered as they are enqueued. */
class QueueRules {
  readonly waits: { readonly key: number; outcome: string }[] = []
  /** What each immediate dequeue returned. */
  readonly immediate: string[] = []
  readonly buffer: number[] = []
  readonly #aborted = new Set<number>()
  readonly #ended = new Map<number, string>()
  readonly #overdue = new Set<number>()
  #sent = 0
  #delivering = false

  get pending() {
    return this.waits.filter(({ outcome }) => outcome === 'pending')
  }

  #interrupt(key: number, outcome: string): void {
    for (const wait of this.pending) if (wait.key === key) wait.outcome = outcome
  }

  /** Enforces a deadline that has passed, as reading its scope does. */
  #enforce(key: number): void {
    if (!this.#overdue.delete(key)) return
    this.#ended.set(key, 'expired')
    this.#interrupt(key, 'expired')
    if (!reentrant.has(key)) return
    this.enqueue()
    this.tryDequeue()
  }

  enqueue(): void {
    this.buffer.push(this.#sent++)
    if (this.#delivering) return
    this.#delivering = true
    for (let [next] = this.pending; next && this.buffer.length > 0; [next] = this.pending) {
      if (this.#overdue.has(next.key)) this.#enforce(next.key)
      else next.outcome = `item ${this.buffer.shift()}`
    }
    this.#delivering = false
  }

  #take(): string | undefined {
    if (this.pending.length > 0 || this.buffer.length === 0) return undefined
    return `item ${this.buffer.shift()}`
  }

  tryDequeue(): void {
    this.immediate.push(this.#take() ?? 'empty')
  }

  dequeue(key: number): void {
    this.#enforce(key)
    const interrupted = this.#ended.get(key) ?? (this.#aborted.has(key) ? 'abort' : undefined)
    this.waits.push({ key, outcome: interrupted ?? this.#take() ?? 'pending' })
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

describe('Queue properties', () => {
  it('gives each value to the oldest uninterrupted consumer or keeps it', async () => {
    await assert(
      property(array(action, { maxLength: 40 }), async (actions) => {
        const queue = new Queue<number>()
        const rules = new QueueRules()
        const immediate: string[] = []
        const deliveries: Promise<string>[] = []
        let sent = 0
        const operations = {
          enqueue: () => void queue.tryEnqueue(sent++),
          tryDequeue: () => void immediate.push(describeResult(queue.tryDequeue())),
        }
        const sources = keys.map((key) => {
          const clock = createVirtualClock()
          // Timers never fire, so only reading the scope reveals an expiry.
          const time = {
            monotonicNow: () => clock.monotonicNow(),
            schedule: () => ({ cancel() {} }),
          }
          const scope = createCancellationScope({ deadline: Deadline.after(second, time), time })
          scope.signal.addEventListener('abort', () => {
            if (!reentrant.has(key) || scope.cancellation?.source !== 'deadline') return
            operations.enqueue()
            operations.tryDequeue()
          })
          return { clock, controller: new AbortController(), scope }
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
            const { clock, controller, scope } = source
            rules[type](key)
            if (type === 'abort') controller.abort('abort')
            else if (type === 'cancel') scope.cancel('cancel')
            else if (type === 'elapse') clock.advanceBy(second)
            else {
              deliveries.push(
                queue
                  .dequeue({ signal: controller.signal, scope })
                  .then(describeResult, (reason: unknown) =>
                    reason instanceof DeadlineExceededError ? 'expired' : String(reason),
                  ),
              )
            }
          }
          expect(queue.snapshot()).toEqual({
            buffered: rules.buffer.length,
            waitingConsumers: rules.pending.length,
          })
        }

        // Serving whoever is left also proves that they were still waiting.
        while (rules.pending.length > 0) {
          operations.enqueue()
          rules.enqueue()
        }
        while (rules.buffer.length > 0) {
          operations.tryDequeue()
          rules.tryDequeue()
        }
        operations.tryDequeue()
        rules.tryDequeue()
        expect(await Promise.all(deliveries)).toEqual(rules.waits.map(({ outcome }) => outcome))
        expect(immediate).toEqual(rules.immediate)
        // Every value has exactly one owner.
        const owned = [...immediate, ...rules.waits.map(({ outcome }) => outcome)].filter(
          (result) => result.startsWith('item'),
        )
        expect(owned.toSorted()).toEqual(
          Array.from({ length: sent }, (_, value) => `item ${value}`).toSorted(),
        )
      }),
      { numRuns: 500 },
    )
  })
})
