import { array, assert, constantFrom, integer, nat, oneof, property, record } from 'fast-check'
import { describe, expect, it } from '@fixture/test-runner'
import { createCancellationScope } from '@resiliencejs/cancellation'
import { ClosedError, Semaphore, type Permit, type WaitOptions } from '../src/index.js'

interface Source {
  readonly options: WaitOptions
  readonly interrupt: () => void
}

function createSource(kind: 'signal' | 'scope'): Source {
  if (kind === 'signal') {
    const controller = new AbortController()
    return {
      options: { signal: controller.signal },
      interrupt: () => controller.abort('interrupted'),
    }
  }
  const scope = createCancellationScope()
  return { options: { scope }, interrupt: () => scope.cancel('interrupted') }
}

function describeReason(reason: unknown): string {
  return ClosedError.is(reason) ? 'closed' : String(reason)
}

async function microtasks(count: number): Promise<void> {
  for (let turn = 0; turn < count; turn++) await Promise.resolve()
}

const action = oneof(
  { weight: 5, arbitrary: record({ type: constantFrom('acquire'), key: nat(3) }) },
  { weight: 3, arbitrary: record({ type: constantFrom('interrupt'), key: nat(3) }) },
  { weight: 4, arbitrary: record({ type: constantFrom('release'), index: nat(9) }) },
  { weight: 1, arbitrary: record({ type: constantFrom('tryAcquire') }) },
  { weight: 5, arbitrary: record({ type: constantFrom('microtask') }) },
  { weight: 1, arbitrary: record({ type: constantFrom('close') }) },
)

/** A request in `models/semaphore/Permit.tla`, where `owned` covers its fulfilled and holding states. */
interface ModelRequest {
  readonly key: number
  state: 'waiting' | 'reserved' | 'owned' | 'ended'
  outcome: string
}

/** The rules of the model with unit weights, written without regard for efficiency. */
class Model {
  readonly requests: ModelRequest[] = []
  readonly #capacity: number
  #closed = false

  constructor(capacity: number) {
    this.#capacity = capacity
  }

  get closed(): boolean {
    return this.#closed
  }

  get used(): number {
    return this.requests.filter(({ state }) => state === 'reserved' || state === 'owned').length
  }

  acquire(key: number): ModelRequest {
    const free = this.used < this.#capacity
    const request: ModelRequest = this.#closed
      ? { key, state: 'ended', outcome: 'closed' }
      : { key, state: free ? 'owned' : 'waiting', outcome: free ? 'owned' : 'pending' }
    this.requests.push(request)
    return request
  }

  release(request: ModelRequest): void {
    request.state = 'ended'
    this.#settle()
  }

  interrupt(key: number): void {
    this.#end((request) => request.key === key, 'interrupted')
    this.#settle()
  }

  close(): void {
    this.#closed = true
    this.#end(() => true, 'closed')
  }

  /** A reservation becomes ownership in the microtask after it was made. */
  fulfill(): void {
    for (const request of this.requests) {
      if (request.state !== 'reserved') continue
      request.state = 'owned'
      request.outcome = 'owned'
    }
  }

  #end(matches: (request: ModelRequest) => boolean, outcome: string): void {
    for (const request of this.requests) {
      const pending = request.state === 'waiting' || request.state === 'reserved'
      if (!pending || !matches(request)) continue
      request.state = 'ended'
      request.outcome = outcome
    }
  }

  #settle(): void {
    for (const request of this.requests) {
      if (this.used === this.#capacity) return
      if (request.state === 'waiting') request.state = 'reserved'
    }
  }
}

describe('Semaphore handoff properties', () => {
  // Conserved, NoIdlePermit, ArrivalOrder, NoOveradmission, OwnershipKept and Served.
  it('follows the checked model through interruptions, releases and closure in any microtask', async () => {
    await assert(
      property(
        integer({ min: 1, max: 3 }),
        array(action, { minLength: 5, maxLength: 60 }),
        async (capacity, actions) => {
          const semaphore = new Semaphore(capacity)
          const model = new Model(capacity)
          const kinds = ['signal', 'scope', 'signal', 'scope'] as const
          const sources = kinds.map(createSource)
          const outcomes = new Map<ModelRequest, string>()
          const held: { readonly permit: Permit; readonly request: ModelRequest }[] = []

          const release = (index: number) => {
            const [owner] = held.splice(index, 1)
            if (owner === undefined) return
            expect(owner.permit.release()).toBe(true)
            model.release(owner.request)
          }
          const microtask = async () => {
            await Promise.resolve()
            model.fulfill()
          }
          const check = () => {
            expect(semaphore.inUse).toBe(model.used)
            expect(semaphore.available).toBe(capacity - model.used)
          }

          for (const step of actions) {
            if (step.type === 'acquire') {
              const source = sources[step.key]
              const request = model.acquire(step.key)
              semaphore.acquire(source?.options).then(
                (permit) => {
                  outcomes.set(request, 'owned')
                  held.push({ permit, request })
                },
                (reason: unknown) => outcomes.set(request, describeReason(reason)),
              )
            } else if (step.type === 'interrupt') {
              sources[step.key]?.interrupt()
              sources[step.key] = createSource(kinds[step.key] ?? 'signal')
              model.interrupt(step.key)
            } else if (step.type === 'release') {
              if (held.length > 0) release(step.index % held.length)
            } else if (step.type === 'tryAcquire') {
              if (model.closed) {
                expect(() => semaphore.tryAcquire()).toThrow(ClosedError)
              } else {
                const permit = semaphore.tryAcquire()
                expect(permit !== undefined).toBe(model.used < capacity)
                if (permit) {
                  const request = model.acquire(-1)
                  outcomes.set(request, 'owned')
                  held.push({ permit, request })
                }
              }
            } else if (step.type === 'close') {
              semaphore.close()
              model.close()
            } else {
              await microtask()
            }
            check()
          }

          // Every wait ends once owners release, with nothing left in use.
          for (let round = 0; round <= actions.length; round++) {
            for (let turn = 0; turn < 3; turn++) {
              await microtask()
              check()
            }
            while (held.length > 0) release(0)
            check()
          }
          expect(semaphore.available).toBe(capacity)
          expect(model.requests.map((request) => outcomes.get(request))).toEqual(
            model.requests.map(({ outcome }) => outcome),
          )
        },
      ),
    )
  })

  it('starts waiting work in arrival order, never after its interruption and never over capacity', async () => {
    const caller = record({
      arrival: nat(4),
      work: nat(6),
      interruption: nat(24),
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
          for (const [index, { arrival, work, interruption, kind }] of callers.entries()) {
            await microtasks(arrival)
            const { options, interrupt } = createSource(kind)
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
              microtasks(interruption).then(() => {
                interrupted.add(index)
                interrupt()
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
