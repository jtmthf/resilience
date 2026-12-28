import { array, assert, constant, constantFrom, nat, oneof, property, record } from 'fast-check'
import { expect, it } from '@fixture/test-runner'
import { ClosedError, ReadWriteLock, type Permit } from '../src/index.js'
import { interruption } from './interruption-source.js'
import { microtasks } from './microtasks.js'

type Mode = 'read' | 'write'

/** A request in `models/semaphore/ReadWrite.tla`, where `owned` covers its fulfilled and holding states. */
interface ModelRequest {
  readonly key: number
  readonly mode: Mode
  state: 'waiting' | 'reserved' | 'owned' | 'ended'
  outcome: 'pending' | 'owned' | 'interrupted' | 'closed'
}

/** The rules of the lock in terms of its modes, without the units that the implementation counts. */
class Model {
  readonly requests: ModelRequest[] = []
  closed = false

  get #admitted(): ModelRequest[] {
    return this.requests.filter(({ state }) => state === 'reserved' || state === 'owned')
  }

  get waiting(): ModelRequest | undefined {
    return this.requests.find(({ state }) => state === 'waiting')
  }

  /** Whether the lock can admit the mode beside those it has admitted. */
  compatible(mode: Mode): boolean {
    const admitted = this.#admitted
    return admitted.length === 0 || (mode === 'read' && admitted.every((r) => r.mode === 'read'))
  }

  free(mode: Mode): boolean {
    return this.waiting === undefined && this.compatible(mode)
  }

  request(key: number, mode: Mode): ModelRequest {
    const free = this.free(mode)
    const request: ModelRequest = this.closed
      ? { key, mode, state: 'ended', outcome: 'closed' }
      : { key, mode, state: free ? 'owned' : 'waiting', outcome: free ? 'owned' : 'pending' }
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
      if (request.key === key && this.#end(request, 'interrupted')) this.#settle()
    }
  }

  close(): void {
    this.closed = true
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

  #end(request: ModelRequest, outcome: 'interrupted' | 'closed'): boolean {
    if (request.state !== 'waiting' && request.state !== 'reserved') return false
    request.state = 'ended'
    request.outcome = outcome
    return true
  }

  #settle(): void {
    let head = this.waiting
    while (head !== undefined && this.compatible(head.mode)) {
      head.state = 'reserved'
      head = this.waiting
    }
  }
}

// Exclusion, ReadersBatched, WriterNotIdle, WriterNotPassed, OwnershipKept and EveryoneServed.
it(
  'follows the checked model in any microtask',
  async () => {
    const mode = constantFrom<Mode[]>('read', 'read', 'write')
    const action = oneof(
      { weight: 6, arbitrary: record({ type: constant('acquire'), key: nat(3), mode }) },
      { weight: 3, arbitrary: record({ type: constant('interrupt'), key: nat(3) }) },
      { weight: 5, arbitrary: record({ type: constant('release'), index: nat(9) }) },
      { weight: 2, arbitrary: record({ type: constant('tryAcquire'), mode }) },
      { weight: 5, arbitrary: record({ type: constant('microtask') }) },
      { weight: 1, arbitrary: record({ type: constant('close') }) },
    )
    await assert(
      property(array(action, { minLength: 5, maxLength: 60 }), async (actions) => {
        const lock = new ReadWriteLock()
        const model = new Model()
        const kinds = ['signal', 'scope', 'signal', 'scope'] as const
        const sources = kinds.map(interruption)
        const outcomes = new Map<ModelRequest, unknown>()
        const held: { readonly permit: Permit; readonly request: ModelRequest }[] = []

        const own = (request: ModelRequest, permit: Permit) => {
          outcomes.set(request, 'owned')
          held.push({ permit, request })
          // Whoever has resumed with a permit can use it, so writers must be alone.
          const owners = held.map((owner) => owner.request.mode)
          if (owners.includes('write')) expect(owners).toEqual(['write'])
        }
        const release = (index: number) => {
          const [owner] = held.splice(index, 1)
          if (owner === undefined) return
          expect(owner.permit.release()).toBe(true)
          expect(owner.permit.release()).toBe(false)
          model.release(owner.request)
        }
        const tryAcquire = (requested: Mode) =>
          requested === 'read' ? lock.tryAcquireRead() : lock.tryAcquireWrite()
        /** Probes both modes, which shows what the lock has admitted without changing it. */
        const check = () => {
          expect(lock.closed).toBe(model.closed)
          for (const probed of ['read', 'write'] as const) {
            if (model.closed) {
              expect(() => tryAcquire(probed)).toThrow(ClosedError)
              continue
            }
            const permit = tryAcquire(probed)
            expect(permit !== undefined).toBe(model.free(probed))
            permit?.release()
          }
        }
        const microtask = async () => {
          await Promise.resolve()
          model.fulfill()
          check()
        }

        for (const step of actions) {
          if (step.type === 'acquire') {
            const options = sources[step.key]?.options
            const request = model.request(step.key, step.mode)
            const acquired =
              step.mode === 'read' ? lock.acquireRead(options) : lock.acquireWrite(options)
            acquired.then(
              (permit) => own(request, permit),
              (reason: unknown) =>
                outcomes.set(request, ClosedError.is(reason) ? 'closed' : reason),
            )
          } else if (step.type === 'interrupt') {
            sources[step.key]?.interrupt('interrupted')
            sources[step.key] = interruption(kinds[step.key] ?? 'signal')
            model.interrupt(step.key)
          } else if (step.type === 'release') {
            if (held.length > 0) release(step.index % held.length)
          } else if (step.type === 'tryAcquire') {
            const permit = model.closed ? undefined : tryAcquire(step.mode)
            if (permit) own(model.request(-1, step.mode), permit)
          } else if (step.type === 'close') {
            lock.close()
            model.close()
          } else {
            await microtask()
          }
          check()
        }

        // Every wait ends once owners release, with the lock free.
        for (let round = 0; round <= actions.length; round++) {
          for (let turn = 0; turn < 3; turn++) await microtask()
          while (held.length > 0) release(0)
          check()
        }
        expect(model.requests.filter(({ state }) => state !== 'ended')).toEqual([])
        expect(model.requests.map((request) => outcomes.get(request))).toEqual(
          model.requests.map(({ outcome }) => outcome),
        )
      }),
      { numRuns: 1_000 },
    )
  },
  // These runs can exceed the default five seconds on a busy CI runner.
  30_000,
)

it('never overlaps a write and loses none, whatever fails or is interrupted', async () => {
  const caller = record({
    mode: constantFrom<Mode[]>('read', 'read', 'write'),
    arrival: nat(4),
    work: nat(6),
    interruptedAfter: nat(24),
    kind: constantFrom('signal', 'scope'),
    fails: constantFrom(false, false, true),
  })
  await assert(
    property(array(caller, { minLength: 2, maxLength: 20 }), async (callers) => {
      const lock = new ReadWriteLock()
      const failure = new Error('failed')
      const started = new Set<number>()
      const active: Mode[] = []
      let written: readonly number[] = []
      const expected: number[] = []
      const waits: Promise<unknown>[] = []
      for (const [index, step] of callers.entries()) {
        const { mode, arrival, work, interruptedAfter, kind, fails } = step
        await microtasks(arrival)
        const { options, interrupt } = interruption(kind)
        const visit = async () => {
          started.add(index)
          active.push(mode)
          if (active.includes('write')) expect(active).toEqual(['write'])
          const before = written
          await microtasks(work)
          // Nobody has written since, whether this caller shares the lock or not.
          expect(written).toBe(before)
          active.splice(active.indexOf(mode), 1)
          if (fails) throw failure
          if (mode === 'write') written = [...before, index]
        }
        const outcome = mode === 'read' ? lock.read(visit, options) : lock.write(visit, options)
        waits.push(
          outcome.then(
            () => {
              if (mode === 'write') expected.push(index)
            },
            (reason: unknown) => expect(reason).toBe(started.has(index) ? failure : 'interrupted'),
          ),
          microtasks(interruptedAfter).then(() => interrupt('interrupted')),
        )
      }
      await Promise.all(waits)
      expect(written).toEqual(expected)
      expect(lock.tryAcquireWrite()?.release()).toBe(true)
    }),
  )
})
