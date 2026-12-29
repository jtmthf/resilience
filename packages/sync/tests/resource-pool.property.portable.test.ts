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
import { DeadlineExceededError } from '@resiliencejs/cancellation'
import { ClosedError, ResourcePool, type Lease, type WaitOptions } from '../src/index.js'
import { interruption } from './interruption-source.js'
import { lateScope } from './late-clock.js'
import { microtasks } from './microtasks.js'

type Outcome = 'pending' | 'interrupted' | 'closed' | `failed ${number}` | `resource ${number}`

/** A caller in `models/pool/Pool.tla`. */
interface Caller {
  state: 'waiting' | 'reserved' | 'owner' | 'ended'
  outcome: Outcome
  readonly late: boolean
  overdue: boolean
}

/** A slot in the model, numbered by the factory call that filled it. Freed slots are removed. */
interface Slot {
  readonly id: number
  phase:
    | 'creating'
    | 'signalled'
    | 'validating'
    | 'abandoned'
    | 'idle'
    | 'reserved'
    | 'leased'
    | 'destroying'
    | 'quarantined'
  holder: Caller | undefined
  /** Whether the pool has called `validate` for the check in progress. */
  started: boolean
  /** Orders the slots whose unfinished work no caller expects. */
  spareSince: number
}

/** The rules of the model, written without regard for efficiency. */
class Model {
  readonly callers: Caller[] = []
  slots: Slot[] = []
  closed = false
  calls = 0
  /** Factory calls told to stop. */
  readonly stopped = new Set<number>()
  /** Whether creation was assigned or transferred to an already-overdue caller. */
  overdueCreationCapture = false
  /** Unclaimed lifecycle failures that settled during shutdown and must reach close. */
  readonly closeFailures: unknown[] = []
  /** The resources passed to `validate`, in order. */
  readonly checked: number[] = []
  #max: number
  readonly #validates: boolean
  /** What the pool's microtasks will do, in the order it scheduled them. */
  readonly #scheduled: (() => void)[] = []
  #spares = 0

  constructor(max: number, validates: boolean) {
    this.#max = max
    this.#validates = validates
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

  arrive(late = false): Caller {
    const caller: Caller = { state: 'waiting', outcome: 'pending', late, overdue: false }
    this.callers.push(caller)
    if (this.closed) this.#end(caller, 'closed')
    else {
      // Slots move to the end when they become idle, so the last is the most recently returned.
      const idle = this.#lastIdle
      if (idle && !this.#validates) this.#lend(idle, caller)
      else this.#supply()
    }
    return caller
  }

  /** A new or healthy resource goes to the first caller, whose own supply the recipient takes over. */
  ready(slot: Slot): void {
    this.#skipRecipient(slot)
    if (!this.closed && this.#excess) {
      this.discard(slot)
      return
    }
    this.#takeOver(slot, this.queue[0])
    this.#offer(slot)
  }

  /** The last caller with a supply gives it up for the one whose resource is discarded. */
  discard(slot: Slot): void {
    this.#skipRecipient(slot)
    this.#takeOver(
      slot,
      this.queue.findLast((caller) => this.#supplyOf(caller)),
    )
    this.#destroy(slot)
    this.#supply()
  }

  failed(slot: Slot): void {
    const { holder } = slot
    if (holder !== undefined && holder.overdue && slot.phase === 'creating') this.#stop(slot)
    this.#remove(slot)
    if (holder) this.#end(holder, holder.overdue ? 'interrupted' : `failed ${slot.id}`)
    else if (this.closed) this.closeFailures.push(`failed ${slot.id}`)
    this.#supply()
  }

  /** Destroys the most recently returned resources first. */
  resize(capacity: number): void {
    if (this.closed) return
    this.#max = capacity
    this.#trim()
    this.#supply()
  }

  get usableCapacity(): number {
    return this.closed ? 0 : Math.max(0, this.#max - this.count('quarantined'))
  }

  /** Confirmation of independent destruction frees a quarantined slot without retrying cleanup. */
  reconcile(slot: Slot): void {
    this.#remove(slot)
    this.#supply()
  }

  /** Slots being destroyed already count toward a reduction. */
  get #excess(): boolean {
    return this.slots.length - this.count('destroying') > this.#max
  }

  get #lastIdle(): Slot | undefined {
    return this.slots.findLast(({ phase }) => phase === 'idle')
  }

  /** Marks expiry while acquisition is unfinished, matching PassDeadline in the TLA+ model. */
  expire(caller: Caller): boolean {
    if (
      !caller.late ||
      caller.overdue ||
      (caller.state !== 'waiting' && caller.state !== 'reserved')
    ) {
      return false
    }
    caller.overdue = true
    return true
  }

  interrupt(caller: Caller): void {
    if (caller.late && !caller.overdue) return
    const slot = this.slots.find(({ holder }) => holder === caller)
    if (caller.state === 'waiting') {
      this.#end(caller, 'interrupted')
      if (slot?.phase === 'creating') this.#stop(slot)
      else if (slot) {
        slot.phase = 'abandoned'
        slot.holder = undefined
      }
    } else if (caller.state === 'reserved' && slot) {
      this.#end(caller, 'interrupted')
      this.#offer(slot)
    }
  }

  /** Runs the reservations, checks and supply passes scheduled by earlier synchronous turns. */
  turn(): void {
    for (const run of this.#scheduled.splice(0)) run()
  }

  release(slot: Slot, invalid: boolean): void {
    if (slot.holder) slot.holder.state = 'ended'
    if (invalid) this.#destroy(slot)
    else if (this.#validates && !this.closed && !this.#excess && this.queue.length > 0) {
      this.#validate(slot)
      this.#scheduled.push(() => this.#supply())
    } else this.#offer(slot)
  }

  destroyed(slot: Slot, fails: boolean): void {
    if (!fails) {
      this.#remove(slot)
      this.#supply()
    } else if (this.closed) {
      this.closeFailures.push(`close failed ${slot.id}`)
      this.#remove(slot)
    } else {
      slot.phase = 'quarantined'
      slot.holder = undefined
      this.#trim()
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    for (const slot of this.slots) {
      if (slot.phase === 'quarantined') this.#remove(slot)
      if (slot.phase === 'creating') this.#stop(slot)
      if (slot.phase === 'validating') slot.holder = undefined
      if (slot.phase === 'idle' || slot.phase === 'reserved') this.#destroy(slot)
    }
    for (const caller of this.callers) {
      if (caller.state === 'waiting' || caller.state === 'reserved') {
        this.#end(caller, caller.overdue ? 'interrupted' : 'closed')
      }
    }
  }

  #trim(): void {
    for (let idle = this.#lastIdle; idle && this.#excess; idle = this.#lastIdle) this.#destroy(idle)
  }

  #startCheck(slot: Slot): void {
    if (this.closed) {
      this.#destroy(slot)
      return
    }
    slot.started = true
    this.checked.push(slot.id)
  }

  #fulfill(slot: Slot, caller: Caller): void {
    // The caller might have left since, and the resource might be reserved for another.
    if (slot.phase !== 'reserved' || slot.holder !== caller) return
    if (caller.overdue) this.interrupt(caller)
    else this.#lend(slot, caller)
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

  #assign(slot: Slot, caller: Caller): void {
    if (slot.phase === 'creating' && caller.overdue) this.overdueCreationCapture = true
    slot.holder = caller
  }

  #spare(slot: Slot): void {
    slot.holder = undefined
    slot.spareSince = this.#spares++
  }

  #validate(slot: Slot): void {
    slot.phase = 'validating'
    slot.started = false
    this.#scheduled.push(() => this.#startCheck(slot))
    this.#spare(slot)
  }

  #supplyOf(caller: Caller): Slot | undefined {
    return this.slots.find(({ holder }) => holder === caller)
  }

  /** Ends an overdue recipient without aborting the work that has just settled. */
  #skipRecipient(slot: Slot): void {
    const { holder } = slot
    if (holder?.overdue !== true) return
    slot.holder = undefined
    this.#end(holder, 'interrupted')
  }

  #takeOver(slot: Slot, other: Caller | undefined): void {
    const { holder } = slot
    slot.holder = undefined
    const supply = holder && other && this.#supplyOf(other)
    if (holder !== undefined && supply !== undefined) this.#assign(supply, holder)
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
    if (this.closed || this.#excess) this.#destroy(slot)
    else if (first) {
      const supply = this.#supplyOf(first)
      if (supply) this.#spare(supply)
      slot.holder = first
      slot.phase = 'reserved'
      first.state = 'reserved'
      this.#scheduled.push(() => this.#fulfill(slot, first))
      if (supply) this.#scheduled.push(() => this.#supply())
    } else {
      this.#remove(slot)
      slot.phase = 'idle'
      slot.holder = undefined
      this.slots.push(slot)
    }
  }

  #supply(): void {
    for (const caller of this.queue) {
      if (this.#supplyOf(caller)) continue
      // The newest spare check, then the most recently returned resource, then the oldest spare creation.
      const spares = this.slots
        .filter(({ holder }) => !holder)
        .toSorted((left, right) => left.spareSince - right.spareSince)
      const idle = this.#lastIdle
      const spare =
        spares.findLast(({ phase }) => phase === 'validating') ??
        idle ??
        spares.find(({ phase }) => phase === 'creating')
      if (spare || this.slots.length < this.#max) {
        if (caller.overdue) {
          this.interrupt(caller)
          continue
        }
        if (spare) {
          if (spare === idle) this.#validate(spare)
          this.#assign(spare, caller)
        } else {
          const slot: Slot = {
            id: this.calls++,
            phase: 'creating',
            holder: undefined,
            started: false,
            spareSince: 0,
          }
          this.#assign(slot, caller)
          this.slots.push(slot)
        }
      }
    }
  }
}

const action = oneof(
  {
    weight: 6,
    arbitrary: record({ type: constant('acquire'), kind: constantFrom('signal', 'scope', 'late') }),
  },
  { weight: 3, arbitrary: record({ type: constant('interrupt'), index: nat(59) }) },
  { weight: 2, arbitrary: record({ type: constant('expire'), index: nat(59) }) },
  { weight: 5, arbitrary: record({ type: constant('settle'), index: nat(9), fails: boolean() }) },
  {
    weight: 4,
    arbitrary: record({ type: constant('release'), index: nat(9), invalid: boolean() }),
  },
  {
    weight: 5,
    arbitrary: record({ type: constant('checked'), index: nat(9), healthy: boolean() }),
  },
  {
    weight: 4,
    arbitrary: record({ type: constant('destroyed'), index: nat(9), fails: boolean() }),
  },
  { weight: 2, arbitrary: record({ type: constant('reconcile'), index: nat(9) }) },
  { weight: 5, arbitrary: record({ type: constant('microtask') }) },
  { weight: 1, arbitrary: record({ type: constant('resize'), capacity: nat(3) }) },
  { weight: 1, arbitrary: record({ type: constant('close') }) },
)

// Accounting, Exclusive, OnlyTrusted, NoStrandedCaller, AssignedFirst, NoOverdueCreation,
// OwnershipKept, Served and Quiescent.
it(
  'follows the checked model of the resource pool, in any microtask',
  async () => {
    await assert(
      property(
        integer({ min: 1, max: 3 }),
        boolean(),
        array(action, { minLength: 5, maxLength: 60 }),
        async (max, validates, actions) => {
          const model = new Model(max, validates)
          // One source each, because the order in which a shared one interrupts its callers varies.
          const interrupts = new Map<Caller, (reason: unknown) => void>()
          const deadlines = new Map<Caller, ReturnType<typeof lateScope>>()
          const factory: (PromiseWithResolvers<number> & { readonly signal: AbortSignal })[] = []
          const destructions = new Map<number, PromiseWithResolvers<void>>()
          const checks = new Map<number, PromiseWithResolvers<boolean>>()
          const checked: number[] = []
          const outcomes = new Map<Caller, string>()
          const leases = new Map<Caller, Lease<number>>()
          let closePromise: Promise<void> | undefined
          let closeOutcome: Promise<{ ok: true } | { ok: false; reason: unknown }> | undefined
          const pool = new ResourcePool<number>({
            max,
            create: ({ signal }) => {
              const call = { ...Promise.withResolvers<number>(), signal }
              factory.push(call)
              return call.promise
            },
            validate: validates
              ? (id) => {
                  const check = Promise.withResolvers<boolean>()
                  checks.set(id, check)
                  checked.push(id)
                  return check.promise
                }
              : undefined,
            destroy: (id) => {
              // A second destruction of one resource would replace the first.
              expect(destructions.has(id)).toBe(false)
              const destruction = Promise.withResolvers<void>()
              destructions.set(id, destruction)
              return destruction.promise
            },
          })
          const check = () => {
            const { size, idle, leased, pending, creating, validating, destroying, closed } = pool
            expect({
              size,
              idle,
              leased,
              pending,
              creating,
              validating,
              destroying,
              closed,
              quarantined: pool.quarantined,
              usableCapacity: pool.usableCapacity,
            }).toEqual({
              size: model.slots.length,
              idle: model.count('idle'),
              leased: model.count('reserved', 'leased'),
              pending: model.pending,
              creating: model.count('creating', 'signalled'),
              validating: model.count('validating', 'abandoned'),
              destroying: model.count('destroying'),
              closed: model.closed,
              quarantined: model.count('quarantined'),
              usableCapacity: model.usableCapacity,
            })
            expect(
              pool.destructionFailures.map(({ value }) => value).sort((a, b) => a - b),
            ).toEqual(
              model.slots
                .filter(({ phase }) => phase === 'quarantined')
                .map(({ id }) => id)
                .sort((a, b) => a - b),
            )
            expect(factory).toHaveLength(model.calls)
            expect(checked).toEqual(model.checked)
            expect(factory.map(({ signal }) => signal.aborted)).toEqual(
              factory.map((_, id) => model.stopped.has(id)),
            )
            // Checks the reference itself, so that it cannot agree with a pool that breaks this rule.
            expect(model.overdueCreationCapture).toBe(false)
          }
          // The pool hears of settled work one microtask later, which is when the model must too.
          const settle = (slot: Slot, fails: boolean) => {
            if (fails) factory[slot.id]?.reject(`failed ${slot.id}`)
            else factory[slot.id]?.resolve(slot.id)
            return () => (fails ? model.failed(slot) : model.ready(slot))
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
          const finishCheck = (slot: Slot, healthy: boolean) => {
            checks.get(slot.id)?.resolve(healthy)
            return () => (healthy ? model.ready(slot) : model.discard(slot))
          }
          const destroyed = (slot: Slot, fails: boolean) => {
            const destruction = destructions.get(slot.id)
            if (fails) destruction?.reject(`close failed ${slot.id}`)
            else destruction?.resolve()
            return () => model.destroyed(slot, fails)
          }
          const reconcile = (slot: Slot): boolean => {
            const failureRecord = pool.destructionFailures.find(({ value }) => value === slot.id)
            if (!failureRecord) throw new Error(`Expected failure record for ${slot.id}`)
            expect(pool.reconcile(failureRecord)).toBe(true)
            expect(pool.reconcile(failureRecord)).toBe(false)
            model.reconcile(slot)
            return true
          }
          const pick = (index: number, ...phases: Slot['phase'][]) => {
            const slots = model.slots.filter(({ phase }) => phases.includes(phase))
            return slots[index % slots.length]
          }
          const pickCheck = (index: number) => {
            const slots = model.slots.filter(
              ({ phase, started }) => (phase === 'validating' || phase === 'abandoned') && started,
            )
            return slots[index % slots.length]
          }

          for (const step of actions) {
            let transition: (() => void) | undefined
            if (step.type === 'acquire') {
              const caller = model.arrive(step.kind === 'late')
              let options: WaitOptions
              if (step.kind === 'late') {
                const deadline = lateScope()
                deadlines.set(caller, deadline)
                options = { scope: deadline.scope }
                interrupts.set(caller, () => deadline.scope.cancellation)
              } else {
                const waiting = interruption(step.kind)
                options = waiting.options
                interrupts.set(caller, waiting.interrupt)
              }
              pool.acquire(options).then(
                (lease) => {
                  outcomes.set(caller, `resource ${lease.value}`)
                  leases.set(caller, lease)
                },
                (reason: unknown) => {
                  let outcome: string
                  if (ClosedError.is(reason)) outcome = 'closed'
                  else if (DeadlineExceededError.is(reason)) outcome = 'interrupted'
                  else outcome = String(reason)
                  outcomes.set(caller, outcome)
                },
              )
            } else if (step.type === 'interrupt') {
              const caller = model.callers[step.index % model.callers.length]
              if (caller) {
                interrupts.get(caller)?.('interrupted')
                model.interrupt(caller)
              }
            } else if (step.type === 'expire') {
              const caller = model.callers[step.index % model.callers.length]
              if (caller && model.expire(caller)) deadlines.get(caller)?.expire()
            } else if (step.type === 'settle') {
              const slot = pick(step.index, 'creating', 'signalled')
              if (slot) transition = settle(slot, step.fails)
            } else if (step.type === 'release') {
              const slot = pick(step.index, 'leased')
              if (slot) release(slot, step.invalid)
            } else if (step.type === 'checked') {
              const slot = pickCheck(step.index)
              if (slot) transition = finishCheck(slot, step.healthy)
            } else if (step.type === 'destroyed') {
              const slot = pick(step.index, 'destroying')
              if (slot) transition = destroyed(slot, step.fails)
            } else if (step.type === 'reconcile') {
              const slot = pick(step.index, 'quarantined')
              if (slot) reconcile(slot)
            } else if (step.type === 'resize') {
              pool.resize(step.capacity)
              model.resize(step.capacity)
            } else if (step.type === 'close') {
              if (!closePromise) {
                closePromise = pool.close()
                closeOutcome = closePromise.then(
                  () => ({ ok: true as const }),
                  (reason: unknown) => ({ ok: false as const, reason }),
                )
              } else {
                expect(pool.close()).toBe(closePromise)
              }
              model.close()
            }
            check()
            if (transition === undefined && step.type !== 'microtask') continue
            // Awaiting a helper here would let more than one microtask pass.
            await Promise.resolve()
            model.turn()
            transition?.()
            check()
          }

          // A pool without capacity serves nobody.
          pool.resize(max)
          model.resize(max)
          // Every wait ends once lifecycle work settles and borrowers release.
          for (let round = 0; round <= 4 * actions.length; round++) {
            if (model.pending + model.slots.length === model.count('idle')) break
            const creating = pick(0, 'creating', 'signalled')
            const leased = pick(0, 'leased')
            if (leased) release(leased, false)
            const destroying = pick(0, 'destroying')
            const checking = pickCheck(0)
            const quarantined = pick(0, 'quarantined')
            if (quarantined) reconcile(quarantined)
            const transitions = [
              creating && settle(creating, false),
              checking && finishCheck(checking, true),
              destroying && destroyed(destroying, false),
            ]
            await Promise.resolve()
            model.turn()
            for (const transition of transitions) transition?.()
            check()
            await microtasks(3)
            for (let turn = 0; turn < 3; turn++) model.turn()
            check()
          }
          await microtasks(3)
          expect(pool.pending).toBe(0)
          expect(pool.size).toBe(pool.idle)
          expect(model.callers.map((caller) => outcomes.get(caller))).toEqual(
            model.callers.map(({ outcome }) => outcome),
          )
          if (closeOutcome) {
            await closeOutcome
            const settled = await closeOutcome
            if (model.closeFailures.length === 0) {
              expect(settled.ok).toBe(true)
            } else {
              expect(settled.ok).toBe(false)
              if (!settled.ok) {
                const distinct = [...new Set(model.closeFailures)]
                if (distinct.length === 1) expect(settled.reason).toBe(distinct[0])
                else if (settled.reason instanceof AggregateError) {
                  expect(settled.reason.errors).toHaveLength(distinct.length)
                  for (const reason of distinct) expect(settled.reason.errors).toContain(reason)
                } else throw new Error('Expected an AggregateError from close')
              }
            }
          }
        },
      ),
      { numRuns: 1_000 },
    )
  },
  // These runs can exceed the default five seconds on a busy CI runner.
  30_000,
)
