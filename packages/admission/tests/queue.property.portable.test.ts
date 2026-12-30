import { array, assert, constantFrom, nat, oneof, property, record } from 'fast-check'
import { DeadlineExceededError } from '@resiliencejs/cancellation'
import { ClosedError } from '@resiliencejs/sync'
import { describe, expect, it } from '@fixture/test-runner'
import { Queue, type DequeueResult } from '../src/index.js'
import { lateScope } from './late-clock.js'

const keys = [0, 1, 2, 3]
/** Expiry of these scopes enqueues a value and tries to take one from an abort listener. */
const reentrant = new Set([2, 3])
/** Expiry of this scope then disposes the queue. */
const disposing = 3

const action = oneof(
  { weight: 5, arbitrary: record({ type: constantFrom('dequeue'), key: nat(3) }) },
  {
    weight: 3,
    arbitrary: record({ type: constantFrom('abort', 'cancel', 'elapse'), key: nat(3) }),
  },
  { weight: 5, arbitrary: record({ type: constantFrom('enqueue', 'tryDequeue', 'resume') }) },
  { weight: 1, arbitrary: record({ type: constantFrom('close', 'dispose') }) },
)

const describeResult = (result: DequeueResult<number>) =>
  result.kind === 'item' ? `item ${result.value}` : result.kind

/** The rules of models/queue/Fifo.tla, with lists for both queues. Values are numbered as they are enqueued. */
class QueueRules {
  readonly waits: { readonly key: number; outcome: string }[] = []
  /** What each immediate dequeue returned. */
  readonly immediate: string[] = []
  readonly buffer: number[] = []
  readonly discarded: number[] = []
  phase: 'open' | 'closed' | 'disposed' = 'open'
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
    if (key === disposing) this.dispose()
  }

  enqueue(): void {
    const value = this.#sent++
    if (this.phase !== 'open') return
    this.buffer.push(value)
    this.#deliver()
  }

  #deliver(): void {
    if (this.#delivering) return
    this.#delivering = true
    for (let [next] = this.pending; next && this.buffer.length > 0; [next] = this.pending) {
      if (this.#overdue.has(next.key)) this.#enforce(next.key)
      else next.outcome = `item ${this.buffer.shift()}`
    }
    if (this.phase !== 'open') this.#endWaits()
    this.#delivering = false
  }

  #endWaits(): void {
    if (this.buffer.length > 0) return
    for (const wait of this.pending) {
      this.#enforce(wait.key)
    }
    for (const wait of this.pending) wait.outcome = 'closed'
  }

  close(): void {
    if (this.phase !== 'open') return
    this.phase = 'closed'
    this.#deliver()
  }

  dispose(): void {
    if (this.phase === 'disposed' || (this.phase === 'closed' && this.buffer.length === 0)) return
    this.phase = 'disposed'
    this.discarded.push(...this.buffer.splice(0))
    this.#endWaits()
  }

  get #refusal(): string | undefined {
    return this.phase !== 'open' && this.buffer.length === 0 ? 'closed' : undefined
  }

  #take(): string | undefined {
    if (this.pending.length > 0 || this.buffer.length === 0) return undefined
    return `item ${this.buffer.shift()}`
  }

  tryDequeue(): void {
    this.immediate.push(this.#take() ?? this.#refusal ?? 'empty')
  }

  dequeue(key: number): void {
    this.#enforce(key)
    const interrupted = this.#ended.get(key) ?? (this.#aborted.has(key) ? 'abort' : undefined)
    this.waits.push({ key, outcome: interrupted ?? this.#take() ?? this.#refusal ?? 'pending' })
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
  it('gives each value to the oldest uninterrupted consumer, keeps it or discards it', async () => {
    await assert(
      property(array(action, { maxLength: 40 }), async (actions) => {
        const discarded: number[] = []
        const queue = new Queue<number>({ onDiscard: (value) => discarded.push(value) })
        const rules = new QueueRules()
        const immediate: string[] = []
        const deliveries: Promise<string>[] = []
        const refused: number[] = []
        let sent = 0
        const operations = {
          enqueue: () => {
            const value = sent++
            try {
              queue.tryEnqueue(value)
            } catch (error) {
              if (!ClosedError.is(error)) throw error
              refused.push(value)
            }
          },
          close: () => queue.close(),
          dispose: () => queue.dispose(),
          tryDequeue: () => void immediate.push(describeResult(queue.tryDequeue())),
        }
        const sources = keys.map((key) => {
          const { scope, expire } = lateScope()
          scope.signal.addEventListener('abort', () => {
            if (!reentrant.has(key) || scope.cancellation?.source !== 'deadline') return
            operations.enqueue()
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
            rules[type](key)
            if (type === 'abort') controller.abort('abort')
            else if (type === 'cancel') scope.cancel('cancel')
            else if (type === 'elapse') expire()
            else {
              deliveries.push(
                queue
                  .dequeue({ signal: controller.signal, scope })
                  .then(describeResult, (reason: unknown) => {
                    if (ClosedError.is(reason)) return 'closed'
                    return reason instanceof DeadlineExceededError ? 'expired' : String(reason)
                  }),
              )
            }
          }
          expect(queue.snapshot()).toEqual({
            buffered: rules.buffer.length,
            waitingConsumers: rules.pending.length,
            closed: rules.phase !== 'open',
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
        expect(discarded).toEqual(rules.discarded)
        // Every value has exactly one owner.
        const owned = [...immediate, ...rules.waits.map(({ outcome }) => outcome)].filter(
          (result) => result.startsWith('item'),
        )
        for (const value of [...discarded, ...refused]) owned.push(`item ${value}`)
        expect(owned.toSorted()).toEqual(
          Array.from({ length: sent }, (_, value) => `item ${value}`).toSorted(),
        )
      }),
      { numRuns: 500 },
    )
  })
})
