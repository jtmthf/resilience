import type { RandomSource } from '@resiliencejs/schedule'
import { createSeededRandom } from '@resiliencejs/schedule/testing'
import { KeyedSemaphore, type Permit } from '@resiliencejs/sync'
import { describeValue } from '../describe.ts'
import type { Workload, WorkloadReport } from '../harness.ts'
import { createRandomSource, type InterruptionSource } from '../interruption.ts'
import { KeySlots } from '../key-slots.ts'
import { createRetentionProbe, type RetentionProbe } from '../retention.ts'
import { SemaphoreModel, type ModelRequest } from '../semaphore-model.ts'
import { nextTurn, randomInteger, releaseOnce } from '../semaphore.ts'
import type { FailureTrace } from '../trace.ts'
import { verifyCoverage, verifyRetained } from '../verify.ts'

const CAPACITY = 4
/** Stops demand from outgrowing what owners can release. */
const MAX_WAITING = 256
/** More than the microtasks from the end of a callback until the next owner knows of its turn. */
const SETTLING_TURNS = 8
const TRACKING_INTERVAL = 10

type KeyedLocks = Pick<KeyedSemaphore<object>, 'run' | 'acquire' | 'tryAcquire' | 'size'>

interface KeyedWorkloadOptions {
  /** The callers to serve, which is also the least that the workload accepts. */
  readonly size: number
  /** Lets a test supply a keyed semaphore with a known defect. */
  readonly create?: (capacity: number) => KeyedLocks
}

/** What the callers of one key should see. It lasts as long as the key is in use. */
interface ActiveKey {
  readonly key: object
  readonly model: SemaphoreModel
  readonly callers: Set<Caller>
  /** A permit from before the key was last forgotten. Its owner releases it again. */
  readonly stale: Permit | undefined
  /**
   * The last caller of each kind to be served after waiting. When one release admits both kinds, a
   * callback starts at once but the owner of a permit learns of it a microtask later.
   */
  readonly lastServed: Record<Ownership['kind'], number>
}

type Ownership =
  | { readonly kind: 'permit'; readonly permit: Permit }
  | { readonly kind: 'callback'; readonly finish: () => void }

interface Caller {
  readonly id: number
  readonly active: ActiveKey
  readonly request: ModelRequest
  readonly source: InterruptionSource
  /** Whether it had to queue, rather than being admitted at once. */
  readonly queued: boolean
  /** What its callback ends with, if it runs one. */
  readonly outcome: { readonly fails: boolean }
  owned?: Ownership
  /** Whether it received the outcome of its callback. */
  returned: boolean
}

async function settle(): Promise<void> {
  for (let turn = 0; turn < SETTLING_TURNS; turn += 1) await Promise.resolve()
}

/** Applies each transition to a keyed semaphore and one semaphore model for each key in use. */
class TransitionRun {
  readonly #locks: KeyedLocks
  readonly #random: RandomSource
  readonly #trace: FailureTrace
  readonly #probe: RetentionProbe
  readonly #keys: KeySlots
  readonly #active = new Map<object, ActiveKey>()
  readonly #owners: Caller[] = []
  readonly #waiting: Caller[] = []
  /** The last permit released for each key. */
  readonly #released = new WeakMap<object, Permit>()
  #arrivals = 0
  #served = 0
  #interrupted = 0
  #rejected = 0
  readonly #reached = {
    queued: 0,
    refused: 0,
    waitingInterrupted: 0,
    reservedInterrupted: 0,
    callbacksInterrupted: 0,
    keysReplaced: 0,
    replacementsProtected: 0,
  }
  /** Found in a callback, where throwing would not reach the workload. */
  #failure: Error | undefined

  constructor({
    locks,
    random,
    trace,
    probe,
  }: {
    readonly locks: KeyedLocks
    readonly random: RandomSource
    readonly trace: FailureTrace
    readonly probe: RetentionProbe
  }) {
    this.#locks = locks
    this.#random = random
    this.#trace = trace
    this.#probe = probe
    this.#keys = new KeySlots({ random, probe })
  }

  get served(): number {
    return this.#served
  }

  async step(): Promise<void> {
    const choice = this.#random.next()
    if (choice < 0.45) await this.#arrive()
    else if (choice < 0.5) await this.#tryAcquire()
    else if (choice < 0.6) await this.#interruptWaiting()
    else if (choice < 0.65) await this.#interruptCallback()
    else await this.#releaseAny()
  }

  /** Fails a run whose random choices missed the states that defects hide in. */
  verifyCoverage(): void {
    verifyCoverage({ reached: this.#reached, trace: this.#trace })
  }

  /** Releases every owner until nobody is left. */
  async drain(): Promise<void> {
    while (this.#owners.length > 0) await this.#releaseAny()
    if (this.#active.size > 0) throw new Error('Callers wait although nobody holds a permit')
    this.#waiting.length = 0
    this.#keys.clear()
  }

  #weight(): number {
    // Squaring favors light callers, so that several owners often share the capacity.
    return 1 + Math.floor(this.#random.next() ** 2 * CAPACITY)
  }

  #use(): ActiveKey {
    const key = this.#keys.pick((candidate) => this.#active.has(candidate))
    let active = this.#active.get(key)
    if (active === undefined) {
      const model = new SemaphoreModel(CAPACITY)
      const stale = this.#released.get(key)
      active = {
        key,
        model,
        callers: new Set(),
        stale,
        lastServed: { permit: -1, callback: -1 },
      }
      this.#active.set(key, active)
      if (stale !== undefined) this.#reached.keysReplaced += 1
    }
    return active
  }

  #createCaller(active: ActiveKey, weight: number): Caller {
    const queued = !active.model.admits(weight)
    const caller: Caller = {
      id: this.#arrivals++,
      active,
      request: active.model.acquire(weight),
      source: createRandomSource(this.#random),
      queued,
      outcome: { fails: this.#random.next() < 0.2 },
      returned: false,
    }
    active.callers.add(caller)
    return caller
  }

  async #arrive(): Promise<void> {
    if (this.#waiting.length >= MAX_WAITING) this.#dropServed()
    if (this.#waiting.length >= MAX_WAITING) return
    const active = this.#use()
    const weight = this.#weight()
    const caller = this.#createCaller(active, weight)
    const { id, source, queued } = caller
    const kind = this.#random.next() < 0.5 ? 'callback' : 'permit'
    this.#trace.record('arrive', { caller: id, kind, weight, queued, source: source.kind })
    if (queued) {
      this.#reached.queued += 1
      this.#waiting.push(caller)
    }
    const options = { ...source.waitOptions, weight }
    // The probe needs the promise that the semaphore returned, not one derived from it.
    const track = <T>(wait: Promise<T>): Promise<T> => {
      if (id % TRACKING_INTERVAL === 0) this.#probe.track(wait)
      return wait
    }
    const wait =
      kind === 'permit'
        ? track(this.#locks.acquire(active.key, options)).then((permit) => {
            this.#own(caller, { kind, permit })
          })
        : track(
            this.#locks.run(
              active.key,
              () => {
                const { promise, resolve, reject } = Promise.withResolvers<object>()
                const { outcome } = caller
                this.#own(caller, {
                  kind,
                  finish: () => (outcome.fails ? reject(outcome) : resolve(outcome)),
                })
                return promise
              },
              options,
            ),
          ).then(
            (value) => this.#receive(caller, { value, failed: false }),
            (reason: unknown) => {
              if (caller.owned === undefined) throw reason
              this.#receive(caller, { value: reason, failed: true })
            },
          )
    wait.catch((reason: unknown) => {
      this.#rejected += 1
      if (caller.request.state !== 'ended' || reason !== id) {
        this.#fail(`Caller ${id} rejected with ${describeValue(reason)}`)
      }
    })
    await this.#settleKey(active)
  }

  async #tryAcquire(): Promise<void> {
    const active = this.#use()
    const weight = this.#weight()
    const admitted = active.model.admits(weight)
    this.#trace.record('tryAcquire', { weight, admitted })
    const permit = this.#locks.tryAcquire(active.key, { weight })
    if ((permit !== undefined) !== admitted) {
      throw new Error(`Expected tryAcquire to ${admitted ? 'admit' : 'refuse'} weight ${weight}`)
    }
    if (permit === undefined) this.#reached.refused += 1
    else this.#own(this.#createCaller(active, weight), { kind: 'permit', permit })
    await this.#settleKey(active)
  }

  #own(caller: Caller, owned: Ownership): void {
    const { id, active, queued } = caller
    if (caller.owned !== undefined) this.#fail(`Caller ${id} was served twice`)
    caller.owned = owned
    this.#served += 1
    this.#owners.push(caller)
    if (!queued) return
    const last = active.lastServed[owned.kind]
    if (id < last) this.#fail(`Caller ${id} was served after caller ${last}`)
    active.lastServed[owned.kind] = id
  }

  /** The outcome of a callback must reach its caller even if it was interrupted meanwhile. */
  #receive(
    caller: Caller,
    { value, failed }: { readonly value: unknown; readonly failed: boolean },
  ): void {
    const { id, outcome } = caller
    if (value !== outcome || failed !== outcome.fails) {
      this.#fail(`Caller ${id} did not receive the outcome of its callback`)
    }
    caller.returned = true
  }

  /** Releases any owner, sometimes interrupting the caller that this admits before it knows. */
  async #releaseAny(): Promise<void> {
    if (this.#owners.length === 0) return
    const index = randomInteger(this.#random, { min: 0, max: this.#owners.length - 1 })
    for (const caller of this.#owners.splice(index, 1)) {
      const { id, active, request, source, owned } = caller
      if (owned === undefined) throw new Error(`Caller ${id} never received its turn`)
      this.#trace.record('release', { caller: id, kind: owned.kind, weight: request.weight })
      active.callers.delete(caller)
      if (owned.kind === 'permit') {
        releaseOnce(owned.permit)
        this.#released.set(active.key, owned.permit)
        active.model.release(request)
        if (this.#random.next() < 0.3) this.#interruptReserved(active)
      } else {
        // The callback frees its key some microtasks after it finishes.
        owned.finish()
        await settle()
        if (this.#failure !== undefined) throw this.#failure
        if (!caller.returned) throw new Error(`Caller ${id} is still waiting for its callback`)
        active.model.release(request)
      }
      await this.#settleKey(active)
      source.dispose()
    }
  }

  #interruptReserved(active: ActiveKey): void {
    for (const caller of active.callers) {
      if (caller.request.state !== 'reserved') continue
      this.#interrupt(caller)
      this.#reached.reservedInterrupted += 1
      return
    }
  }

  async #interruptWaiting(): Promise<void> {
    this.#dropServed()
    if (this.#waiting.length === 0) return
    const index = randomInteger(this.#random, { min: 0, max: this.#waiting.length - 1 })
    for (const caller of this.#waiting.splice(index, 1)) {
      this.#interrupt(caller)
      this.#reached.waitingInterrupted += 1
      await this.#settleKey(caller.active)
    }
  }

  /** Interrupts a callback that has started, which must keep its capacity until it finishes. */
  async #interruptCallback(): Promise<void> {
    const callbacks = this.#owners.filter(({ owned }) => owned?.kind === 'callback')
    if (callbacks.length === 0) return
    const caller = callbacks[randomInteger(this.#random, { min: 0, max: callbacks.length - 1 })]
    if (caller === undefined) throw new Error('Callback index out of range')
    this.#trace.record('interrupt', { caller: caller.id, state: caller.request.state })
    caller.source.interrupt(caller.id)
    this.#reached.callbacksInterrupted += 1
    await this.#settleKey(caller.active)
  }

  #interrupt({ id, active, request, source }: Caller): void {
    this.#trace.record('interrupt', { caller: id, state: request.state, source: source.kind })
    active.model.interrupt(request)
    this.#interrupted += 1
    source.interrupt(id)
  }

  /** Forgets callers that no longer wait. */
  #dropServed(): void {
    const waiting = this.#waiting.filter(({ request }) => request.state === 'waiting')
    this.#waiting.splice(0, this.#waiting.length, ...waiting)
  }

  #fail(message: string): void {
    this.#failure ??= new Error(message)
  }

  /** Lets the callers of one key learn of their turn, then compares it with its model. */
  async #settleKey(active: ActiveKey): Promise<void> {
    await settle()
    const { key, model, callers, stale } = active
    model.fulfill()
    if (this.#failure !== undefined) throw this.#failure
    if (this.#rejected !== this.#interrupted) {
      throw new Error(`Expected ${this.#interrupted} rejected callers, received ${this.#rejected}`)
    }
    for (const caller of callers) {
      const { state } = caller.request
      if (state === 'ended') callers.delete(caller)
      else if ((state === 'owned') !== (caller.owned !== undefined)) {
        throw new Error(
          `Caller ${caller.id} ${caller.owned ? 'was served' : 'was not served'} while ${state}`,
        )
      }
    }
    if (model.inUse === 0 && model.pending === 0) this.#active.delete(key)
    this.#checkSize()
    if (stale === undefined || !this.#active.has(key)) return
    if (stale.release()) throw new Error('A permit was released twice')
    this.#reached.replacementsProtected += 1
    this.#checkSize()
  }

  #checkSize(): void {
    if (this.#locks.size !== this.#active.size) {
      throw new Error(`Expected ${this.#active.size} active keys, received ${this.#locks.size}`)
    }
  }
}

export function keyedTransitions({
  size,
  create = (capacity): KeyedLocks => new KeyedSemaphore(capacity),
}: KeyedWorkloadOptions): Workload {
  return {
    name: 'keyed-transitions',
    description: 'Compare random callers of hot and independent keys with a model of each key',
    minimum: size,
    seed: 185n,
    async run({ seed, trace }): Promise<WorkloadReport> {
      const locks = create(CAPACITY)
      const probe = createRetentionProbe()
      const random = createSeededRandom(seed)
      const run = new TransitionRun({ locks, random, trace, probe })
      for (let steps = 1; run.served < size; steps += 1) {
        await run.step()
        if (steps % 1_024 === 0) await nextTurn()
      }
      // Draining serves the last callers, so the count that the report claims is taken first.
      const operations = run.served
      run.verifyCoverage()
      await run.drain()
      trace.record('quiescent', { operations })
      const retained = await verifyRetained({ probe, trace })
      // This also keeps the semaphore reachable until the count is taken.
      const permit = locks.tryAcquire({}, { weight: CAPACITY })
      if (permit === undefined) throw new Error('A new key refused its whole capacity')
      releaseOnce(permit)
      if (locks.size !== 0) throw new Error(`Expected no active keys, received ${locks.size}`)
      return { operations, retained }
    },
  }
}
