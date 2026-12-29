import { checkInteger } from './check-integer.js'
import { BrokenBarrierError, ClosedError } from './errors.js'
import type { DisposalHook } from './host-types.js'
import { interruptionOf, nothing, Waiter, type WaitOptions } from './waiter.js'

/** A round that accepts arrivals. Its identity tells whether a late interruption still concerns it. */
interface Round {
  readonly status: 'open'
  /** Its participants in arrival order. None leaves without ending the round for them all. */
  readonly waiters: Waiter[]
}

type State =
  | Round
  | { readonly status: 'broken'; readonly round: Round; readonly error: BrokenBarrierError }
  | { readonly status: 'closed' }

function openRound(): Round {
  return { status: 'open', waiters: [] }
}

function catchUp({ waiters }: Round): void {
  for (const waiter of waiters) waiter.catchUp()
}

/** Rejects everyone in a round that has already been replaced, except those interrupted earlier. */
function rejectAll(round: Round, error: unknown): void {
  catchUp(round)
  for (const waiter of round.waiters) waiter.reject(error)
  for (const waiter of round.waiters) waiter.release()
  // In V8, the stack of an error can keep the round of its callers alive until something reads it.
  round.waiters.length = 0
}

/**
 * Lets a fixed number of participants wait for each other, round after round.
 * The last arrival releases them all and starts a fresh round.
 *
 * If a participant is interrupted, nobody can complete its round. The round
 * breaks, its other participants reject with a `BrokenBarrierError`, and so do
 * later arrivals until {@link reset}.
 *
 * Closing the barrier rejects pending and future arrivals with a `ClosedError`.
 * The barrier can be declared with `using`, which closes it at the end of the
 * block.
 */
// oxlint-disable-next-line typescript/no-unsafe-declaration-merging -- A computed method would not compile for consumers without the disposal declarations. The static block defines it.
export interface Barrier extends DisposalHook {}

// oxlint-disable-next-line typescript/no-unsafe-declaration-merging -- See above.
export class Barrier {
  readonly #participants: number
  #state: State = openRound()

  static {
    this.prototype[Symbol.dispose] = function dispose(this: Barrier): void {
      this.close()
    }
  }

  /** @throws {RangeError} if the number of participants is not a positive safe integer. */
  constructor(participants: number) {
    checkInteger(participants, { name: 'Participants', min: 1, max: Number.MAX_SAFE_INTEGER })
    this.#participants = participants
  }

  /** Whether the current round broke, so that arrivals reject until {@link reset}. False once closed. */
  get broken(): boolean {
    return this.#state.status === 'broken'
  }

  /**
   * Fulfills once the required number of participants have arrived in this
   * round. Rejects with the original reason if this arrival is interrupted
   * first, or was before it started. Rejects with a `BrokenBarrierError` if the
   * round breaks, whose `cause` is the reason of the interrupted participant,
   * and with a `ClosedError` if the barrier is closed.
   *
   * An arrival that fails, even for invalid options, breaks the round. Its
   * peers would otherwise wait for a participant that never comes.
   */
  arriveAndWait(options?: WaitOptions): Promise<void> {
    // Checking for an interruption can run listeners that replace the round this arrival was meant for.
    const state = this.#state
    const fail = (reason: unknown): void => this.#interrupt(state, reason)
    try {
      const interruption = interruptionOf(options)
      if (interruption !== undefined) {
        fail(interruption.reason)
        return Promise.reject(interruption.reason)
      }
      if (state.status === 'closed') return Promise.reject(new ClosedError())
      if (state.status === 'broken') return Promise.reject(state.error)
      // The last arrival never pends, so it need not follow its sources.
      const last = state.waiters.length + 1 === this.#participants
      const waiter = new Waiter(last ? undefined : options, fail)
      if (waiter.ended) return waiter.promise
      // Listeners of an interruption can arrive at a full round before it breaks. They break with it.
      state.waiters.push(waiter)
      if (!last || this.#complete(state)) return waiter.promise
      // The listeners that ran may have interrupted this arrival too. Its own reason comes first.
      waiter.promise.catch(nothing)
      const late = interruptionOf(options)
      return late === undefined ? waiter.promise.then() : Promise.reject(late.reason)
    } catch (error) {
      // The options are invalid or the clock behind the scope's deadline failed.
      fail(error)
      return Promise.reject(error)
    }
  }

  /**
   * Opens a fresh round. An occupied round breaks first, without a `cause`
   * unless a participant had already been interrupted. Has no effect while
   * nobody waits at an unbroken barrier or once it is closed.
   */
  reset(): void {
    const state = this.#state
    if (state.status === 'broken') this.#state = openRound()
    if (state.status !== 'open' || state.waiters.length === 0) return
    catchUp(state)
    if (this.#state === state) this.#break(state, new BrokenBarrierError('The barrier was reset'))
    // Ending the waits can run listeners that close the barrier or reset it, and break a later round.
    const ended = this.#state
    if (ended.status === 'broken' && ended.round === state) this.#state = openRound()
  }

  /** Permanently rejects pending and future arrivals with a `ClosedError`. Repeated calls have no effect. */
  close(): void {
    // An interruption that came first breaks the round before it can close.
    if (this.#state.status === 'open') catchUp(this.#state)
    const state = this.#state
    this.#state = { status: 'closed' }
    if (state.status === 'open' && state.waiters.length > 0) rejectAll(state, new ClosedError())
  }

  /** Releases the round and returns true, unless catching up finds an interruption or runs a listener that ends it. */
  #complete(round: Round): boolean {
    catchUp(round)
    if (this.#state !== round) return false
    this.#state = openRound()
    for (const waiter of round.waiters) waiter.resolve(nothing)
    for (const waiter of round.waiters) waiter.release()
    return true
  }

  /** Breaks the round that a failed arrival was meant for. A round that is already over stays as it ended. */
  #interrupt(state: State, reason: unknown): void {
    if (this.#state !== state || state.status !== 'open') return
    this.#break(state, new BrokenBarrierError(undefined, { cause: reason }))
  }

  #break(round: Round, error: BrokenBarrierError): void {
    // Change the state first, so that further interruptions neither replace the cause nor break it again.
    this.#state = { status: 'broken', round, error }
    rejectAll(round, error)
  }
}
