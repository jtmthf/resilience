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
import { describe, expect, it } from '@fixture/test-runner'
import { createCancellationScope } from '@resiliencejs/cancellation'
import { ClosedError, Semaphore, type Permit } from '../src/index.js'
import { interruption } from './interruption-source.js'
import { microtasks } from './microtasks.js'

function describeReason(reason: unknown): string {
  return ClosedError.is(reason) ? 'closed' : String(reason)
}

interface Bounds {
  readonly maxCapacity: number
  readonly maxWeight: number
  readonly minCapacity: number
  readonly resizes: boolean
}

/** The case that #140 started from. */
const unit: Bounds = { maxCapacity: 3, maxWeight: 1, minCapacity: 1, resizes: false }
const weighted: Bounds = { maxCapacity: 4, maxWeight: 4, minCapacity: 0, resizes: true }

function scenario({ maxCapacity, maxWeight, minCapacity, resizes }: Bounds) {
  const weight = integer({ min: 1, max: maxWeight })
  const capacity = integer({ min: minCapacity, max: maxCapacity })
  const arbitraries = [
    { weight: 5, arbitrary: record({ type: constant('acquire'), key: nat(3), weight }) },
    { weight: 3, arbitrary: record({ type: constant('interrupt'), key: nat(3) }) },
    { weight: 4, arbitrary: record({ type: constant('release'), index: nat(9) }) },
    { weight: 1, arbitrary: record({ type: constant('tryAcquire'), weight }) },
    { weight: 5, arbitrary: record({ type: constant('microtask') }) },
    { weight: 1, arbitrary: record({ type: constant('close') }) },
  ] as const
  const resize = { weight: 3, arbitrary: record({ type: constant('resize'), capacity }) } as const
  const action = resizes ? oneof(...arbitraries, resize) : oneof(...arbitraries)
  return record({ capacity, actions: array(action, { minLength: 5, maxLength: 60 }) })
}

type Outcome = 'pending' | 'owned' | 'interrupted' | 'closed'

/** A request in `models/semaphore/Permit.tla`, where `owned` covers its fulfilled and holding states. */
interface ModelRequest {
  readonly key: number
  readonly weight: number
  state: 'waiting' | 'reserved' | 'owned' | 'ended'
  outcome: Outcome
}

/** The rules of the model, written without regard for efficiency. */
class Model {
  readonly requests: ModelRequest[] = []
  capacity: number
  #closed = false

  constructor(capacity: number) {
    this.capacity = capacity
  }

  get closed(): boolean {
    return this.#closed
  }

  get used(): number {
    return this.requests
      .filter(({ state }) => state === 'reserved' || state === 'owned')
      .reduce((total, { weight }) => total + weight, 0)
  }

  get pending(): number {
    return this.requests.filter(({ state }) => state === 'waiting' || state === 'reserved').length
  }

  get head(): ModelRequest | undefined {
    return this.requests.find(({ state }) => state === 'waiting')
  }

  fits(weight: number): boolean {
    return this.head === undefined && this.used + weight <= this.capacity
  }

  acquire({ key, weight }: { readonly key: number; readonly weight: number }): ModelRequest {
    const free = this.fits(weight)
    const request: ModelRequest = this.#closed
      ? { key, weight, state: 'ended', outcome: 'closed' }
      : { key, weight, state: free ? 'owned' : 'waiting', outcome: free ? 'owned' : 'pending' }
    this.requests.push(request)
    return request
  }

  release(request: ModelRequest): void {
    request.state = 'ended'
    this.#settle()
  }

  interrupt(key: number): void {
    // Each interruption is its own transition, so the queue is reconsidered between them.
    for (const request of this.requests) {
      if (request.key !== key || !this.#end(request, 'interrupted')) continue
      this.#settle()
    }
  }

  resize(capacity: number): void {
    if (this.#closed) return
    this.capacity = capacity
    this.#settle()
  }

  close(): void {
    this.#closed = true
    for (const request of this.requests) this.#end(request, 'closed')
  }

  /** A reservation becomes ownership in the microtask after it was made. */
  fulfill(): void {
    for (const request of this.requests) {
      if (request.state !== 'reserved') continue
      request.state = 'owned'
      request.outcome = 'owned'
    }
  }

  #end(request: ModelRequest, outcome: Outcome): boolean {
    if (request.state !== 'waiting' && request.state !== 'reserved') return false
    request.state = 'ended'
    request.outcome = outcome
    return true
  }

  #settle(): void {
    let { head } = this
    while (head !== undefined && this.used + head.weight <= this.capacity) {
      head.state = 'reserved'
      head = this.head
    }
  }
}

describe('Semaphore handoff properties', () => {
  // Conserved, NoStrandedHead, ArrivalOrder, NoOveradmission, OwnershipKept, ResizeRevokesNothing
  // and Served. With unit weights, NoStrandedHead is NoIdlePermit.
  it.each([
    ['unit weights at a fixed capacity', unit],
    ['weights and resizing', weighted],
  ])(
    'follows the checked model with %s, in any microtask',
    async (_, bounds) => {
      await assert(
        property(scenario(bounds), async ({ capacity: initial, actions }) => {
          const { maxCapacity } = bounds
          const semaphore = new Semaphore(initial, { maxCapacity })
          const model = new Model(initial)
          const kinds = ['signal', 'scope', 'signal', 'scope'] as const
          const sources = kinds.map(interruption)
          const outcomes = new Map<ModelRequest, string>()
          const held: { readonly permit: Permit; readonly request: ModelRequest }[] = []

          const release = (index: number) => {
            const [owner] = held.splice(index, 1)
            if (owner === undefined) return
            expect(owner.permit.release()).toBe(true)
            expect(owner.permit.release()).toBe(false)
            model.release(owner.request)
          }
          const check = () => {
            const { capacity, available, inUse, pending, closed } = semaphore
            expect({ capacity, available, inUse, pending, closed }).toEqual({
              capacity: model.capacity,
              available: Math.max(0, model.capacity - model.used),
              inUse: model.used,
              pending: model.pending,
              closed: model.closed,
            })
            if (model.head !== undefined) expect(model.head.weight).toBeGreaterThan(available)
          }
          const microtask = async () => {
            await Promise.resolve()
            model.fulfill()
            check()
          }

          for (const step of actions) {
            if (step.type === 'acquire') {
              const { key, weight } = step
              const request = model.acquire({ key, weight })
              semaphore.acquire({ ...sources[key]?.options, weight }).then(
                (permit) => {
                  outcomes.set(request, 'owned')
                  held.push({ permit, request })
                },
                (reason: unknown) => outcomes.set(request, describeReason(reason)),
              )
            } else if (step.type === 'interrupt') {
              sources[step.key]?.interrupt('interrupted')
              sources[step.key] = interruption(kinds[step.key] ?? 'signal')
              model.interrupt(step.key)
            } else if (step.type === 'release') {
              if (held.length > 0) release(step.index % held.length)
            } else if (step.type === 'tryAcquire') {
              const { weight } = step
              if (model.closed) {
                expect(() => semaphore.tryAcquire({ weight })).toThrow(ClosedError)
              } else {
                const permit = semaphore.tryAcquire({ weight })
                expect(permit !== undefined).toBe(model.fits(weight))
                if (permit) {
                  const request = model.acquire({ key: -1, weight })
                  outcomes.set(request, 'owned')
                  held.push({ permit, request })
                }
              }
            } else if (step.type === 'resize') {
              semaphore.resize(step.capacity)
              model.resize(step.capacity)
            } else if (step.type === 'close') {
              semaphore.close()
              model.close()
            } else {
              await microtask()
            }
            check()
          }

          // Every wait ends once owners release and every weight fits, with nothing left in use.
          if (bounds.resizes) {
            semaphore.resize(maxCapacity)
            model.resize(maxCapacity)
          }
          for (let round = 0; round <= actions.length; round++) {
            for (let turn = 0; turn < 3; turn++) await microtask()
            while (held.length > 0) release(0)
            check()
          }
          expect(semaphore.inUse).toBe(0)
          expect(semaphore.pending).toBe(0)
          expect(model.requests.map((request) => outcomes.get(request))).toEqual(
            model.requests.map(({ outcome }) => outcome),
          )
        }),
        // Stranding the queue behind an interrupted head takes about 200 runs to find.
        { numRuns: 1_000 },
      )
    },
    // These runs can exceed the default five seconds on a busy CI runner.
    30_000,
  )

  it('starts waiting work in arrival order, never after its interruption and never over capacity', async () => {
    const caller = record({
      arrival: nat(4),
      work: nat(6),
      interruptedAfter: nat(24),
      kind: constantFrom('signal', 'scope'),
    })
    await assert(
      property(
        integer({ min: 1, max: 3 }),
        array(caller, { minLength: 2, maxLength: 20 }),
        async (capacity, callers) => {
          const semaphore = new Semaphore(capacity)
          const started: number[] = []
          const immediate = new Set<number>()
          const interrupted = new Set<number>()
          const waits: Promise<unknown>[] = []
          let active = 0
          for (const [index, { arrival, work, interruptedAfter, kind }] of callers.entries()) {
            await microtasks(arrival)
            const { options, interrupt } = interruption(kind)
            const { available } = semaphore
            const outcome = semaphore.run(async () => {
              expect(interrupted.has(index)).toBe(false)
              started.push(index)
              active++
              expect(active).toBeLessThanOrEqual(capacity)
              await microtasks(work)
              active--
              return index
            }, options)
            // A free unit means that nobody is waiting for one, so taking it at once overtakes no one.
            expect(started.includes(index)).toBe(available > 0)
            if (available > 0) immediate.add(index)
            waits.push(
              outcome.then(
                (value) => expect(value).toBe(index),
                (reason: unknown) => {
                  expect(reason).toBe('interrupted')
                  expect(started).not.toContain(index)
                },
              ),
              microtasks(interruptedAfter).then(() => {
                interrupted.add(index)
                interrupt('interrupted')
              }),
            )
          }
          await Promise.all(waits)
          const waited = started.filter((index) => !immediate.has(index))
          expect(waited).toEqual(waited.toSorted((left, right) => left - right))
          expect(semaphore.available).toBe(capacity)
        },
      ),
    )
  })
})

describe('a long semaphore queue', () => {
  // A linear search or scan for each caller would take billions of steps and time out.
  const callers = 100_000

  it('hands over permits one at a time without searching the queue', async () => {
    const semaphore = new Semaphore(1)
    const owner = await semaphore.acquire()
    let next = 0
    const waits = Array.from({ length: callers }, (_, index) =>
      semaphore.run(() => {
        if (index !== next++) throw new Error('Expected arrival order')
      }),
    )
    owner.release()
    await Promise.all(waits)
    expect(next).toBe(callers)
    expect(semaphore.available).toBe(1)
  })

  it('admits every caller that fits after one resize', async () => {
    const semaphore = new Semaphore(0, { maxCapacity: 3 * callers })
    const waits = Array.from({ length: callers }, (_, index) =>
      semaphore.acquire({ weight: (index % 3) + 1 }),
    )
    semaphore.resize(3 * callers)
    const permits = await Promise.all(waits)
    expect(semaphore.pending).toBe(0)
    for (const permit of permits) permit.release()
    expect(semaphore.inUse).toBe(0)
  })

  it('unlinks interrupted callers from any position', async () => {
    const semaphore = new Semaphore(1)
    const owner = await semaphore.acquire()
    const scopes = Array.from({ length: callers }, () => createCancellationScope())
    const waits = scopes.map((scope) => semaphore.acquire({ scope }))
    const last = semaphore.acquire()
    const outcomes = Promise.allSettled(waits)
    // From the middle outwards, which is far from both ends for most of the queue.
    for (let offset = 0; offset < callers / 2; offset++) {
      scopes[callers / 2 + offset]?.cancel('stopped')
      scopes[callers / 2 - 1 - offset]?.cancel('stopped')
    }
    expect((await outcomes).every(({ status }) => status === 'rejected')).toBe(true)
    owner.release()
    expect((await last).release()).toBe(true)
    expect(semaphore.available).toBe(1)
  })

  it('wakes or closes every caller together', async () => {
    const semaphore = new Semaphore(callers)
    const owners = Array.from({ length: callers }, () => semaphore.tryAcquire())
    const woken = Array.from({ length: callers }, () => semaphore.acquire())
    const closed = Promise.allSettled(Array.from({ length: callers }, () => semaphore.acquire()))
    for (const owner of owners) owner?.release()
    const permits = await Promise.all(woken)
    semaphore.close()
    expect((await closed).every(({ status }) => status === 'rejected')).toBe(true)
    expect(semaphore.inUse).toBe(callers)
    for (const permit of permits) permit.release()
    expect(semaphore.inUse).toBe(0)
  })
})
