import {
  array,
  assert,
  constant,
  constantFrom,
  integer,
  nat,
  oneof,
  property,
  record,
} from 'fast-check'
import { expect, it } from '@fixture/test-runner'
import { ClosedError, KeyedSemaphore, type Permit } from '../src/index.js'
import { interruption } from './interruption-source.js'
import { throwsClosed } from './throws-closed.js'

const KEYS = ['a', 'b', 'c'] as const
type Key = (typeof KEYS)[number]

/** A request in `models/keyed/KeyedSemaphore.tla`, where `owned` covers its fulfilled and holding states. */
interface ModelRequest {
  readonly key: Key
  readonly source: number
  readonly weight: number
  state: 'waiting' | 'reserved' | 'owned' | 'released' | 'interrupted' | 'closed'
}

/** The rules of the semaphore as one list of requests, without a map or anything to reclaim. */
class Model {
  readonly requests: ModelRequest[] = []
  readonly capacity: number
  closed = false

  constructor(capacity: number) {
    this.capacity = capacity
  }

  /** Keys that somebody owns, has reserved or waits for. */
  get used(): Set<Key> {
    const using = this.requests.filter(({ state }) =>
      ['waiting', 'reserved', 'owned'].includes(state),
    )
    return new Set(using.map(({ key }) => key))
  }

  /** Capacity that a new caller of the key could take at once. */
  free(key: Key): number {
    const requests = this.requests.filter((request) => request.key === key)
    if (requests.some(({ state }) => state === 'waiting')) return 0
    return this.capacity - this.#admitted(key)
  }

  request({ key, source, weight }: Omit<ModelRequest, 'state'>): ModelRequest {
    const state = weight <= this.free(key) ? 'owned' : 'waiting'
    const request: ModelRequest = { key, source, weight, state: this.closed ? 'closed' : state }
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

  #admitted(key: Key): number {
    return this.requests
      .filter((request) => request.key === key)
      .filter(({ state }) => state === 'reserved' || state === 'owned')
      .reduce((total, { weight }) => total + weight, 0)
  }

  #settle(key: Key): void {
    for (const request of this.requests) {
      if (request.key !== key || request.state !== 'waiting') continue
      if (this.#admitted(key) + request.weight > this.capacity) return
      request.state = 'reserved'
    }
  }
}

// WithinCapacity, KeyKept, NoIdleKey, NoStrandedHead, ArrivalOrder, OwnershipKept and Served.
it.each([
  ['one unit per key, as in KeyedMutex', 1],
  ['weights', 3],
])(
  'follows the checked model with %s, in any microtask',
  async (_, capacity) => {
    const weight = integer({ min: 1, max: capacity })
    const key = constantFrom(...KEYS)
    const action = oneof(
      { weight: 6, arbitrary: record({ type: constant('acquire'), key, source: nat(3), weight }) },
      { weight: 3, arbitrary: record({ type: constant('interrupt'), source: nat(3) }) },
      { weight: 5, arbitrary: record({ type: constant('release'), index: nat(9) }) },
      { weight: 2, arbitrary: record({ type: constant('tryAcquire'), key, weight }) },
      { weight: 5, arbitrary: record({ type: constant('microtask') }) },
      { weight: 1, arbitrary: record({ type: constant('close') }) },
    )
    await assert(
      property(array(action, { minLength: 5, maxLength: 60 }), async (actions) => {
        const semaphore = new KeyedSemaphore<Key>(capacity)
        const model = new Model(capacity)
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
        /** Also probes every key, which shows exactly how much of it is free without changing it. */
        const check = () => {
          // Late releases must not touch whatever the key is used for now.
          expect(released.some((permit) => permit.release())).toBe(false)
          expect(semaphore.closed).toBe(model.closed)
          const used = model.used
          expect(semaphore.size).toBe(used.size)
          for (const probed of KEYS) {
            if (model.closed) {
              expect(throwsClosed(() => semaphore.tryAcquire(probed))).toBe(true)
              continue
            }
            const free = model.free(probed)
            if (free < capacity) {
              expect(semaphore.tryAcquire(probed, { weight: free + 1 })).toBeUndefined()
            }
            if (free > 0) {
              expect(semaphore.tryAcquire(probed, { weight: free })?.release()).toBe(true)
            }
          }
          expect(semaphore.size).toBe(used.size)
        }
        const microtask = async () => {
          await Promise.resolve()
          model.fulfill()
          check()
        }

        for (const step of actions) {
          if (step.type === 'acquire') {
            const request = model.request(step)
            const options = { ...sources[step.source]?.options, weight: step.weight }
            semaphore.acquire(step.key, options).then(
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
            const permit = model.closed ? undefined : semaphore.tryAcquire(step.key, step)
            if (permit) own(model.request({ ...step, source: -1 }), permit)
          } else if (step.type === 'close') {
            semaphore.close()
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
        expect(semaphore.size).toBe(0)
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
