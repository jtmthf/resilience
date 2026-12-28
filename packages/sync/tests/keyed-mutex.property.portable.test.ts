import { array, assert, constant, constantFrom, nat, oneof, property, record } from 'fast-check'
import { expect, it } from '@fixture/test-runner'
import { ClosedError, KeyedMutex, type Permit } from '../src/index.js'
import { interruption } from './interruption-source.js'
import { microtasks } from './microtasks.js'

const KEYS = ['a', 'b', 'c'] as const
type Key = (typeof KEYS)[number]

/** A request in `models/keyed/KeyedMutex.tla`, where `owned` covers its fulfilled and holding states. */
interface ModelRequest {
  readonly key: Key
  readonly source: number
  state: 'waiting' | 'reserved' | 'owned' | 'released' | 'interrupted' | 'closed'
}

/** The rules of the mutex as one list of requests, without a map or anything to reclaim. */
class Model {
  readonly requests: ModelRequest[] = []
  closed = false

  /** Keys that somebody owns, has reserved or waits for. */
  get used(): Set<Key> {
    const using = this.requests.filter(({ state }) =>
      ['waiting', 'reserved', 'owned'].includes(state),
    )
    return new Set(using.map(({ key }) => key))
  }

  request(key: Key, source: number): ModelRequest {
    const state = this.used.has(key) ? 'waiting' : 'owned'
    const request: ModelRequest = { key, source, state: this.closed ? 'closed' : state }
    this.requests.push(request)
    return request
  }

  release(request: ModelRequest): void {
    request.state = 'released'
    this.#settle(request.key)
  }

  interrupt(source: number): void {
    // Each interruption is its own transition, so the queue is reconsidered between them.
    for (const request of this.requests) {
      if (request.source === source && this.#end(request, 'interrupted')) this.#settle(request.key)
    }
  }

  close(): void {
    this.closed = true
    for (const request of this.requests) this.#end(request, 'closed')
  }

  /** A reservation becomes ownership in the microtask after it was made. */
  fulfill(): void {
    for (const request of this.requests) {
      if (request.state === 'reserved') request.state = 'owned'
    }
  }

  #end(request: ModelRequest, state: 'interrupted' | 'closed'): boolean {
    if (request.state !== 'waiting' && request.state !== 'reserved') return false
    request.state = state
    return true
  }

  #settle(key: Key): void {
    const requests = this.requests.filter((request) => request.key === key)
    if (requests.some(({ state }) => state === 'reserved' || state === 'owned')) return
    const next = requests.find(({ state }) => state === 'waiting')
    if (next) next.state = 'reserved'
  }
}

// Exclusion, KeyKept, NoIdleKey, NoStrandedWaiter, ArrivalOrder, OwnershipKept and Served.
it(
  'follows the checked model in any microtask',
  async () => {
    const key = constantFrom(...KEYS)
    const action = oneof(
      { weight: 6, arbitrary: record({ type: constant('acquire'), key, source: nat(3) }) },
      { weight: 3, arbitrary: record({ type: constant('interrupt'), source: nat(3) }) },
      { weight: 5, arbitrary: record({ type: constant('release'), index: nat(9) }) },
      { weight: 2, arbitrary: record({ type: constant('tryAcquire'), key }) },
      { weight: 5, arbitrary: record({ type: constant('microtask') }) },
      { weight: 1, arbitrary: record({ type: constant('close') }) },
    )
    await assert(
      property(array(action, { minLength: 5, maxLength: 60 }), async (actions) => {
        const mutex = new KeyedMutex<Key>()
        const model = new Model()
        const kinds = ['signal', 'scope', 'signal', 'scope'] as const
        const sources = kinds.map(interruption)
        const outcomes = new Map<ModelRequest, unknown>()
        const held: { readonly permit: Permit; readonly request: ModelRequest }[] = []
        const released: Permit[] = []

        const own = (request: ModelRequest, permit: Permit) => {
          outcomes.set(request, 'owned')
          held.push({ permit, request })
        }
        const release = (index: number) => {
          const [owner] = held.splice(index, 1)
          if (owner === undefined) return
          expect(owner.permit.release()).toBe(true)
          released.push(owner.permit)
          model.release(owner.request)
        }
        /** Also probes every key, which shows whether it is free without changing it. */
        const check = () => {
          // Late releases must not touch whatever the key is used for now.
          for (const permit of released) expect(permit.release()).toBe(false)
          expect(mutex.closed).toBe(model.closed)
          const owners = held.map(({ request }) => request.key)
          expect(new Set(owners).size).toBe(owners.length)
          const used = model.used
          expect(mutex.size).toBe(used.size)
          for (const probed of KEYS) {
            if (model.closed) {
              expect(() => mutex.tryAcquire(probed)).toThrow(ClosedError)
              continue
            }
            const permit = mutex.tryAcquire(probed)
            expect(permit !== undefined).toBe(!used.has(probed))
            permit?.release()
          }
          expect(mutex.size).toBe(used.size)
        }
        const microtask = async () => {
          await Promise.resolve()
          model.fulfill()
          check()
        }

        for (const step of actions) {
          if (step.type === 'acquire') {
            const request = model.request(step.key, step.source)
            mutex.acquire(step.key, sources[step.source]?.options).then(
              (permit) => own(request, permit),
              (reason: unknown) =>
                outcomes.set(request, ClosedError.is(reason) ? 'closed' : reason),
            )
          } else if (step.type === 'interrupt') {
            sources[step.source]?.interrupt('interrupted')
            sources[step.source] = interruption(kinds[step.source] ?? 'signal')
            model.interrupt(step.source)
          } else if (step.type === 'release') {
            if (held.length > 0) release(step.index % held.length)
          } else if (step.type === 'tryAcquire') {
            const permit = model.closed ? undefined : mutex.tryAcquire(step.key)
            if (permit) own(model.request(step.key, -1), permit)
          } else if (step.type === 'close') {
            mutex.close()
            model.close()
          } else {
            await microtask()
          }
          check()
        }

        // Every wait ends once owners release, with no key left.
        for (let round = 0; round <= actions.length; round++) {
          for (let turn = 0; turn < 3; turn++) await microtask()
          while (held.length > 0) release(0)
          check()
        }
        expect(mutex.size).toBe(0)
        expect(model.requests.map((request) => outcomes.get(request))).toEqual(
          model.requests.map(({ state }) => (state === 'released' ? 'owned' : state)),
        )
      }),
      { numRuns: 1_000 },
    )
  },
  // These runs can exceed the default five seconds on a busy CI runner.
  30_000,
)

it('loses no update to any key, whatever fails or is interrupted, while one key is stuck', async () => {
  const caller = record({
    key: constantFrom(...KEYS),
    arrival: nat(4),
    work: nat(6),
    interruptedAfter: nat(24),
    kind: constantFrom('signal', 'scope'),
    fails: constantFrom(false, false, true),
  })
  await assert(
    property(array(caller, { minLength: 2, maxLength: 20 }), async (callers) => {
      const mutex = new KeyedMutex<string>()
      const stuck = mutex.tryAcquire('stuck')
      const failure = new Error('failed')
      const started: number[] = []
      const written = new Map<Key, readonly number[]>()
      const expected = new Map<Key, readonly number[]>()
      const waits: Promise<unknown>[] = []
      for (const [index, step] of callers.entries()) {
        const { key, arrival, work, interruptedAfter, kind, fails } = step
        await microtasks(arrival)
        const { options, interrupt } = interruption(kind)
        const update = async () => {
          started.push(index)
          const before = written.get(key) ?? []
          await microtasks(work)
          if (fails) throw failure
          written.set(key, [...before, index])
        }
        waits.push(
          mutex.runExclusive(key, update, options).then(
            () => expected.set(key, [...(expected.get(key) ?? []), index]),
            (reason: unknown) =>
              expect(reason).toBe(started.includes(index) ? failure : 'interrupted'),
          ),
          microtasks(interruptedAfter).then(() => interrupt('interrupted')),
        )
      }
      await Promise.all(waits)
      expect(written).toEqual(expected)
      for (const key of KEYS) {
        const order = started.filter((index) => callers[index]?.key === key)
        expect(order).toEqual(order.toSorted((left, right) => left - right))
      }
      expect(mutex.size).toBe(1)
      expect(stuck?.release()).toBe(true)
      expect(mutex.size).toBe(0)
    }),
  )
})
