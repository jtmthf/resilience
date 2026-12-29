import {
  array,
  assert,
  boolean,
  constant,
  constantFrom,
  integer,
  nat,
  oneof,
  property,
  record,
} from 'fast-check'
import { expect, it } from '@fixture/test-runner'
import { ClosedError, ResourcePool, type Lease } from '../src/index.js'
import { interruption } from './interruption-source.js'
import { microtasks } from './microtasks.js'

type Outcome = 'pending' | 'interrupted' | 'closed' | `failed ${number}` | `resource ${number}`

/** A caller in `models/pool/Pool.tla`. */
interface Caller {
  state: 'waiting' | 'reserved' | 'owner' | 'ended'
  outcome: Outcome
}

/** A slot in the model, numbered by the factory call that filled it. Freed slots are removed. */
interface Slot {
  readonly id: number
  phase: 'creating' | 'signalled' | 'idle' | 'reserved' | 'leased' | 'destroying'
  holder: Caller | undefined
}

/** The rules of the model, written without regard for efficiency. */
class Model {
  readonly callers: Caller[] = []
  slots: Slot[] = []
  closed = false
  created = 0
  /** Factory calls told to stop. */
  readonly stopped = new Set<number>()
  readonly #max: number

  constructor(max: number) {
    this.#max = max
  }

  count(...phases: Slot['phase'][]): number {
    return this.slots.filter(({ phase }) => phases.includes(phase)).length
  }

  get queue(): Caller[] {
    return this.callers.filter(({ state }) => state === 'waiting')
  }

  get pending(): number {
    return this.callers.filter(({ state }) => state === 'waiting' || state === 'reserved').length
  }

  arrive(): Caller {
    const caller: Caller = { state: 'waiting', outcome: 'pending' }
    this.callers.push(caller)
    if (this.closed) this.#end(caller, 'closed')
    else {
      // Slots move to the end when they become idle, so the last is the most recently returned.
      const idle = this.slots.findLast(({ phase }) => phase === 'idle')
      if (idle) this.#lend(idle, caller)
      else this.#supply()
    }
    return caller
  }

  finishCreation(slot: Slot): void {
    this.#offer(slot)
  }

  failed(slot: Slot): void {
    const { holder } = slot
    this.#remove(slot)
    if (holder) this.#end(holder, `failed ${slot.id}`)
    this.#supply()
  }

  interrupt(caller: Caller): void {
    const slot = this.slots.find(({ holder }) => holder === caller)
    if (caller.state === 'waiting') {
      if (slot) this.#stop(slot)
      this.#end(caller, 'interrupted')
    } else if (caller.state === 'reserved' && slot) {
      this.#end(caller, 'interrupted')
      this.#offer(slot)
    }
  }

  /** A reservation becomes ownership in the microtask after it was made. */
  fulfill(): void {
    for (const slot of this.slots) {
      if (slot.phase === 'reserved' && slot.holder) this.#lend(slot, slot.holder)
    }
  }

  release(slot: Slot, invalid: boolean): void {
    if (slot.holder) slot.holder.state = 'ended'
    if (invalid) this.#destroy(slot)
    else this.#offer(slot)
  }

  destroyed(slot: Slot): void {
    this.#remove(slot)
    this.#supply()
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    for (const slot of this.slots) {
      if (slot.phase === 'creating') this.#stop(slot)
      if (slot.phase === 'idle' || slot.phase === 'reserved') this.#destroy(slot)
    }
    for (const caller of this.callers) {
      if (caller.state === 'waiting' || caller.state === 'reserved') this.#end(caller, 'closed')
    }
  }

  #lend(slot: Slot, caller: Caller): void {
    slot.phase = 'leased'
    slot.holder = caller
    caller.state = 'owner'
    caller.outcome = `resource ${slot.id}`
  }

  #end(caller: Caller, outcome: Outcome): void {
    caller.state = 'ended'
    caller.outcome = outcome
  }

  #stop(slot: Slot): void {
    slot.phase = 'signalled'
    slot.holder = undefined
    this.stopped.add(slot.id)
  }

  #destroy(slot: Slot): void {
    slot.phase = 'destroying'
    slot.holder = undefined
  }

  #remove(slot: Slot): void {
    this.slots = this.slots.filter((other) => other !== slot)
  }

  #offer(slot: Slot): void {
    const [first] = this.queue
    slot.holder = first
    if (this.closed) this.#destroy(slot)
    else if (first) {
      for (const other of this.slots)
        if (other !== slot && other.holder === first) other.holder = undefined
      slot.phase = 'reserved'
      first.state = 'reserved'
      this.#supply()
    } else {
      this.#remove(slot)
      slot.phase = 'idle'
      this.slots.push(slot)
    }
  }

  #supply(): void {
    for (const caller of this.queue) {
      if (this.slots.some(({ holder }) => holder === caller)) continue
      const spare = this.slots.find(({ phase, holder }) => phase === 'creating' && !holder)
      if (spare) spare.holder = caller
      else if (this.slots.length < this.#max) {
        this.slots.push({ id: this.created++, phase: 'creating', holder: caller })
      }
    }
  }
}

const action = oneof(
  {
    weight: 6,
    arbitrary: record({ type: constant('acquire'), kind: constantFrom('signal', 'scope') }),
  },
  { weight: 3, arbitrary: record({ type: constant('interrupt'), index: nat(59) }) },
  { weight: 5, arbitrary: record({ type: constant('settle'), index: nat(9), fails: boolean() }) },
  {
    weight: 4,
    arbitrary: record({ type: constant('release'), index: nat(9), invalid: boolean() }),
  },
  { weight: 3, arbitrary: record({ type: constant('destroyed'), index: nat(9) }) },
  { weight: 5, arbitrary: record({ type: constant('microtask') }) },
  { weight: 1, arbitrary: record({ type: constant('close') }) },
)

// Accounting, Exclusive, NoStrandedCaller, AssignedFirst, OwnershipKept, Served and Quiescent.
it(
  'follows the checked model of the resource pool, in any microtask',
  async () => {
    await assert(
      property(
        integer({ min: 1, max: 3 }),
        array(action, { minLength: 5, maxLength: 60 }),
        async (max, actions) => {
          const model = new Model(max)
          // One source each, because the order in which a shared one interrupts its callers varies.
          const interrupts = new Map<Caller, (reason: unknown) => void>()
          const factory: (PromiseWithResolvers<number> & { readonly signal: AbortSignal })[] = []
          const destructions = new Map<number, PromiseWithResolvers<void>>()
          const outcomes = new Map<Caller, string>()
          const leases = new Map<Caller, Lease<number>>()
          const pool = new ResourcePool<number>({
            max,
            create: ({ signal }) => {
              const call = { ...Promise.withResolvers<number>(), signal }
              factory.push(call)
              return call.promise
            },
            destroy: (id) => {
              // A second destruction of one resource would replace the first.
              expect(destructions.has(id)).toBe(false)
              const destruction = Promise.withResolvers<void>()
              destructions.set(id, destruction)
              return destruction.promise
            },
          })
          const check = () => {
            const { size, idle, leased, pending, creating, destroying, closed } = pool
            expect({ size, idle, leased, pending, creating, destroying, closed }).toEqual({
              size: model.slots.length,
              idle: model.count('idle'),
              leased: model.count('reserved', 'leased'),
              pending: model.pending,
              creating: model.count('creating', 'signalled'),
              destroying: model.count('destroying'),
              closed: model.closed,
            })
            expect(size).toBeLessThanOrEqual(max)
            expect(factory).toHaveLength(model.created)
            expect(factory.map(({ signal }) => signal.aborted)).toEqual(
              factory.map((_, id) => model.stopped.has(id)),
            )
          }
          // The pool hears of settled work one microtask later, which is when the model must too.
          const settle = (slot: Slot, fails: boolean) => {
            if (fails) factory[slot.id]?.reject(`failed ${slot.id}`)
            else factory[slot.id]?.resolve(slot.id)
            return () => (fails ? model.failed(slot) : model.finishCreation(slot))
          }
          const release = (slot: Slot, invalid: boolean) => {
            const lease = slot.holder && leases.get(slot.holder)
            // The caller owns the lease, although its promise has yet to run the reaction.
            if (!lease) return
            expect(lease.value).toBe(slot.id)
            if (invalid) lease.invalidate()
            void lease.release()
            void lease.release()
            model.release(slot, invalid)
          }
          const destroyed = (slot: Slot) => {
            destructions.get(slot.id)?.resolve()
            return () => model.destroyed(slot)
          }
          const pick = (index: number, ...phases: Slot['phase'][]) => {
            const slots = model.slots.filter(({ phase }) => phases.includes(phase))
            return slots[index % slots.length]
          }

          for (const step of actions) {
            let transition: (() => void) | undefined
            if (step.type === 'acquire') {
              const caller = model.arrive()
              const { options, interrupt } = interruption(step.kind)
              interrupts.set(caller, interrupt)
              pool.acquire(options).then(
                (lease) => {
                  outcomes.set(caller, `resource ${lease.value}`)
                  leases.set(caller, lease)
                },
                (reason: unknown) =>
                  outcomes.set(caller, ClosedError.is(reason) ? 'closed' : String(reason)),
              )
            } else if (step.type === 'interrupt') {
              const caller = model.callers[step.index % model.callers.length]
              if (caller) {
                interrupts.get(caller)?.('interrupted')
                model.interrupt(caller)
              }
            } else if (step.type === 'settle') {
              const slot = pick(step.index, 'creating', 'signalled')
              if (slot) transition = settle(slot, step.fails)
            } else if (step.type === 'release') {
              const slot = pick(step.index, 'leased')
              if (slot) release(slot, step.invalid)
            } else if (step.type === 'destroyed') {
              const slot = pick(step.index, 'destroying')
              if (slot) transition = destroyed(slot)
            } else if (step.type === 'close') {
              pool.close()
              model.close()
            }
            check()
            if (transition === undefined && step.type !== 'microtask') continue
            // Awaiting a helper here would let more than one microtask pass.
            await Promise.resolve()
            model.fulfill()
            transition?.()
            check()
          }

          // Every wait ends once lifecycle work settles and borrowers release.
          for (let round = 0; round <= 2 * actions.length; round++) {
            if (model.pending + model.slots.length === model.count('idle')) break
            const creating = pick(0, 'creating', 'signalled')
            const leased = pick(0, 'leased')
            if (leased) release(leased, false)
            const destroying = pick(0, 'destroying')
            const transitions = [
              creating && settle(creating, false),
              destroying && destroyed(destroying),
            ]
            await Promise.resolve()
            model.fulfill()
            for (const transition of transitions) transition?.()
            check()
            await microtasks(3)
            model.fulfill()
            check()
          }
          await microtasks(3)
          expect(pool.pending).toBe(0)
          expect(pool.size).toBe(pool.idle)
          expect(model.callers.map((caller) => outcomes.get(caller))).toEqual(
            model.callers.map(({ outcome }) => outcome),
          )
        },
      ),
      { numRuns: 1_000 },
    )
  },
  // These runs can exceed the default five seconds on a busy CI runner.
  30_000,
)
