import type { WaitOptions } from '@resiliencejs/sync'
import { DrainCycle, type DrainResult } from './drain-cycle.js'
import type {
  DrainEvent,
  DrainEventHandler,
  DrainEventType,
  DrainSnapshot,
  DrainState,
} from './drain-events.js'
import { EventDelivery } from './event-delivery.js'
import { CLOSED, DRAINING, register, type RegisterResult } from './registration.js'

export interface DrainControllerOptions {
  /**
   * Receives each transition synchronously, after it took effect. Failures are
   * ignored. The controller creates no events without it.
   */
  readonly onEvent?: DrainEventHandler | undefined
}

type IntakeState =
  | { readonly status: 'open'; readonly lastCycle: number }
  /** The cycle that closed registration, which can have finished. */
  | { readonly status: 'paused' | 'closed'; readonly cycle: DrainCycle }

/**
 * Lets a changing set of participants, such as workers, finish and then tells you that none are
 * left. {@link drain} refuses new participants until {@link resume}, and {@link close} does so for good.
 *
 * It only counts participants. Telling them to stop is up to the application.
 */
export class DrainController {
  #intake: IntakeState = { status: 'open', lastCycle: 0 }
  #participants = 0
  readonly #events: EventDelivery<DrainEvent> | undefined
  /** Whether a change has yet to tell every wait how its cycle ended. Events come after that. */
  #isTelling = false
  readonly #leave = (): void => {
    this.#participants--
    this.#record('participant.released')
    if (this.#intake.status !== 'open') this.#finishIfEmpty(this.#intake.cycle)
    this.#flush()
  }

  /** @throws {TypeError} if `onEvent` is not a function. */
  constructor({ onEvent }: DrainControllerOptions = {}) {
    if (onEvent !== undefined && typeof onEvent !== 'function') {
      throw new TypeError('Expected onEvent to be a function')
    }
    this.#events = onEvent && new EventDelivery(onEvent)
  }

  snapshot(): DrainSnapshot {
    const intake = this.#intake
    return {
      state: this.#state,
      participants: this.#participants,
      cycle: intake.status === 'open' ? intake.lastCycle : intake.cycle.number,
    }
  }

  /**
   * Adds a participant, which counts until its registration is released. Refuses it as `draining`
   * from {@link drain} until {@link resume}, and as `closed` after {@link close}.
   */
  tryRegister(): RegisterResult {
    const { status } = this.#intake
    if (status !== 'open') return status === 'paused' ? DRAINING : CLOSED
    this.#participants++
    const registration = register(this.#leave)
    this.#record('participant.registered')
    this.#flush()
    return { kind: 'registered', registration }
  }

  /**
   * Refuses new participants and fulfills as `drained` once none are left, which is at once if there
   * are none now. Fulfills as `resumed` if {@link resume} comes first. If a drain has already begun or
   * the controller is closed, this begins nothing and reports the same cycle.
   *
   * The options affect only this wait, which rejects with the original reason if it is interrupted,
   * or was before it started. The drain begins and continues regardless.
   */
  drain(options?: WaitOptions): Promise<DrainResult> {
    const intake = this.#intake
    if (intake.status !== 'open') return intake.cycle.wait(options)
    const cycle = new DrainCycle(intake.lastCycle + 1)
    this.#intake = { status: 'paused', cycle }
    this.#begin(cycle)
    // Without participants, the drain has ended. Its event handlers must come too late to interrupt this wait.
    const wait = cycle.wait(options)
    this.#flush()
    return wait
  }

  /**
   * Accepts participants again. An unfinished drain ends as `resumed`, and the participants that are
   * left count towards the next one.
   *
   * Returns whether the controller accepts participants now. That is false once it is closed, which
   * this cannot undo, or if an abort listener or `onEvent` that runs meanwhile closes or drains it.
   */
  resume(): boolean {
    const intake = this.#intake
    if (intake.status !== 'paused') return intake.status === 'open'
    const { cycle } = intake
    this.#intake = { status: 'open', lastCycle: cycle.number }
    if (cycle.pending) cycle.end('resumed')
    this.#record('controller.resumed')
    this.#tell(cycle)
    this.#flush()
    return this.#state === 'open'
  }

  /**
   * Permanently refuses new participants. Those that are left can finish, and {@link drain} tells when
   * they have. A drain in progress continues, but cannot be resumed. Repeated calls have no effect.
   */
  close(): void {
    const intake = this.#intake
    if (intake.status === 'closed') return
    const begins = intake.status === 'open'
    const cycle = begins ? new DrainCycle(intake.lastCycle + 1) : intake.cycle
    this.#intake = { status: 'closed', cycle }
    this.#record('controller.closed')
    if (begins) this.#begin(cycle)
    this.#flush()
  }

  get #state(): DrainState {
    const { status } = this.#intake
    if (status === 'open') return status
    if (status === 'paused') return this.#participants === 0 ? 'drained' : 'draining'
    return this.#participants === 0 ? 'closed' : 'closing'
  }

  #begin(cycle: DrainCycle): void {
    this.#record('drain.started')
    this.#finishIfEmpty(cycle)
  }

  /** Call it in the same turn as the change that can have left nobody, before any other code runs. */
  #finishIfEmpty(cycle: DrainCycle): void {
    if (this.#participants > 0) return
    cycle.end('drained')
    this.#record('drain.completed')
    this.#tell(cycle)
  }

  /** Listeners that run meanwhile can change the controller, which can tell the waits of another cycle. */
  #tell(cycle: DrainCycle): void {
    const isNested = this.#isTelling
    this.#isTelling = true
    try {
      cycle.tell()
    } finally {
      this.#isTelling = isNested
    }
  }

  /** Delivers the recorded events, unless the change that is under way has to finish first and does so. */
  #flush(): void {
    if (!this.#isTelling) this.#events?.flush()
  }

  /** Creates an event, if anyone receives it, for the next {@link #flush}. */
  #record(type: DrainEventType): void {
    this.#events?.hold({ type, ...this.snapshot() })
  }
}
