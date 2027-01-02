import { AsyncSignal, type WaitOptions } from '@resiliencejs/sync'
import type { AsyncDisposalHook } from '@resiliencejs/sync/internal'
import type { Duration, DurationInput, Timer, TimerHandle } from '@resiliencejs/time'
import { systemTimeSource } from '@resiliencejs/time/system'
import { EventDelivery } from './event-delivery.js'
import { durationFrom } from './supplied-time.js'
import type {
  CompleteShutdownReport,
  ShutdownEvent,
  ShutdownEventHandler,
  ShutdownFailure,
  ShutdownReport,
  ShutdownSnapshot,
  ShutdownState,
} from './shutdown-report.js'
import { ShutdownError } from './shutdown-error.js'
import { participantsOf, type Participant, type ShutdownStage } from './shutdown-stages.js'

export interface ShutdownOptions<Name extends string = string> {
  /** How long components can take to finish what they are doing, over all stages together. */
  readonly grace: DurationInput
  /** How long to wait, once the grace period is over and components were asked to cancel. */
  readonly cancellationWait: DurationInput
  /**
   * What to stop, in order. The components of a stage stop at the same time, and the next stage
   * begins once they have all finished. Put whatever others use in a later stage than its users.
   */
  readonly stages: readonly ShutdownStage<Name>[]
  /** Measures both budgets. The host's time by default. */
  readonly time?: Timer | undefined
  /**
   * Receives each transition synchronously, after it took effect. Failures are
   * ignored. The shutdown creates no events without it.
   */
  readonly onEvent?: ShutdownEventHandler<NoInfer<Name>> | undefined
}

/**
 * Stops the components of an application once, in stages, and reports what is left if that takes too
 * long. Nothing in a later stage is asked to stop until every `stop` of the earlier ones has settled,
 * even after the report, so that a resource does not close while it is in use.
 *
 * It does not listen for host signals or end the process. Declared with `await using`, it runs at the
 * end of the block, which then throws a {@link ShutdownError} unless every component stopped in time
 * and without failing.
 */
// The static block installs the disposal hook even for consumers without its declarations.
/* oxlint-disable typescript/no-unsafe-declaration-merging */
// oxlint-disable-next-line no-unused-vars -- must match the class type parameter
export interface Shutdown<Name extends string = string> extends AsyncDisposalHook {}
export class Shutdown<Name extends string = string> {
  /* oxlint-enable typescript/no-unsafe-declaration-merging */
  readonly #grace: Duration
  readonly #cancellationWait: Duration
  readonly #time: Timer
  readonly #stages: readonly (readonly Participant<Name>[])[]
  readonly #events: EventDelivery<ShutdownEvent<Name>> | undefined
  #state: ShutdownState = 'ready'
  /** The position of the stage that is stopping. */
  #stage = -1
  /** How many components of that stage have yet to finish. */
  #busy = 0
  #timer: TimerHandle | undefined
  readonly #failures: ShutdownFailure<Name>[] = []
  #report: ShutdownReport<Name> | undefined
  readonly #reported = new AsyncSignal()
  readonly #quiescence = Promise.withResolvers<CompleteShutdownReport<Name>>()

  static {
    if (typeof Symbol.asyncDispose === 'symbol') {
      Object.defineProperty(this.prototype, Symbol.asyncDispose, {
        value(this: Shutdown): Promise<void> {
          return this.#dispose()
        },
        configurable: true,
        writable: true,
      })
    }
  }

  /** @throws {TypeError | RangeError} if an option is invalid or two components share a name. */
  constructor(options: ShutdownOptions<Name>) {
    const { grace, cancellationWait, stages, time = systemTimeSource, onEvent } = options
    this.#grace = durationFrom(grace, 'grace')
    this.#cancellationWait = durationFrom(cancellationWait, 'cancellationWait')
    if (typeof time.schedule !== 'function') {
      throw new TypeError('Expected time to be a time source that can start timers')
    }
    if (onEvent !== undefined && typeof onEvent !== 'function') {
      throw new TypeError('Expected onEvent to be a function')
    }
    this.#time = time
    this.#stages = participantsOf(stages)
    this.#events = onEvent && new EventDelivery(onEvent)
  }

  /**
   * Fulfills once every component has stopped, which can be long after {@link run} reported an
   * incomplete shutdown. The report then includes the failures that came later. It never rejects, and
   * reading it does not begin the shutdown.
   */
  get quiescence(): Promise<CompleteShutdownReport<Name>> {
    return this.#quiescence.promise
  }

  snapshot(): ShutdownSnapshot<Name> {
    return {
      state: this.#state,
      stopping: this.#names('stopping'),
      waiting: this.#names('waiting'),
      failures: [...this.#failures],
    }
  }

  /**
   * Begins the shutdown, unless it has begun, and fulfills with its report: `complete` once every
   * component has stopped, or `incomplete` when both budgets are over. Every caller receives the same
   * one. Failures of components are part of the report and do not reject.
   *
   * The options affect only this wait, which rejects with the original reason if it is interrupted,
   * or was before it started. The shutdown begins and continues regardless.
   *
   * It also rejects with the error of a time source that cannot start the grace period. Nothing has
   * begun then, so you can call it again.
   */
  run(options?: WaitOptions): Promise<ShutdownReport<Name>> {
    if (this.#state !== 'ready') return this.#wait(options)
    try {
      this.#timer = this.#time.schedule(this.#grace, () => this.#endGrace())
    } catch (error) {
      return Promise.reject(error)
    }
    this.#state = 'stopping'
    this.#events?.hold({ type: 'shutdown.started' })
    this.#beginNextStage()
    // The shutdown can already be complete. Its event handler must come too late to interrupt this wait.
    const wait = this.#wait(options)
    this.#events?.flush()
    return wait
  }

  async #wait(options: WaitOptions | undefined): Promise<ShutdownReport<Name>> {
    await this.#reported.wait(options)
    return this.#report ?? this.#quiescence.promise
  }

  async #dispose(): Promise<void> {
    const report = await this.run()
    if (report.kind === 'incomplete' || report.failures.length > 0) throw new ShutdownError(report)
  }

  #beginNextStage(): void {
    const stage = this.#stages[++this.#stage]
    if (stage === undefined) {
      this.#complete()
      return
    }
    // Counted first, so that one that stops at once does not end the stage before the others begin.
    this.#busy = stage.length
    for (const participant of stage) {
      participant.progress = 'stopping'
      this.#events?.hold({ type: 'component.stopping', component: participant.name })
      this.#call(participant, 'stop')
    }
    if (this.#state === 'cancelling' || this.#state === 'incomplete') this.#cancel(stage)
  }

  #cancel(stage: readonly Participant<Name>[]): void {
    for (const participant of stage) {
      if (participant.progress !== 'stopping' || participant.cancelled) continue
      participant.cancelled = true
      this.#call(participant, 'cancel')
    }
  }

  #call(participant: Participant<Name>, during: 'stop' | 'cancel'): void {
    participant.calls++
    const fail = (error: unknown): void => {
      const failure = Object.freeze({ component: participant.name, during, error })
      this.#failures.push(failure)
      this.#events?.hold({ type: 'component.failed', ...failure })
      this.#endCall(participant)
    }
    // Events go out in the same turn, before anyone who waits for the change can go on.
    const settle = (end: () => void): void => {
      end()
      this.#events?.flush()
    }
    try {
      const result = participant.call(during)
      if (result !== undefined) {
        void Promise.resolve(result).then(
          () => settle(() => this.#endCall(participant)),
          (error: unknown) => settle(() => fail(error)),
        )
        return
      }
    } catch (error) {
      fail(error)
      return
    }
    this.#endCall(participant)
  }

  #endCall(participant: Participant<Name>): void {
    if (--participant.calls > 0) return
    participant.progress = 'stopped'
    this.#events?.hold({ type: 'component.stopped', component: participant.name })
    if (--this.#busy === 0) this.#beginNextStage()
  }

  #endGrace(): void {
    if (this.#state !== 'stopping') return
    this.#state = 'cancelling'
    this.#events?.hold({ type: 'shutdown.cancelling' })
    let failure: { readonly error: unknown } | undefined
    try {
      this.#timer = this.#time.schedule(this.#cancellationWait, () => this.#endWait())
    } catch (error) {
      failure = { error }
    }
    this.#cancel(this.#stages[this.#stage] ?? [])
    if (failure !== undefined) {
      this.#events?.hold({ type: 'timer.failed', ...failure })
      this.#endWait()
    }
    this.#events?.flush()
  }

  #endWait(): void {
    if (this.#state !== 'cancelling') return
    this.#state = 'incomplete'
    const report = Object.freeze({
      kind: 'incomplete',
      stopping: Object.freeze(this.#names('stopping')),
      waiting: Object.freeze(this.#names('waiting')),
      failures: Object.freeze([...this.#failures]),
    })
    this.#events?.hold({ type: 'shutdown.incomplete', report })
    this.#tell(report)
    this.#events?.flush()
  }

  #complete(): void {
    this.#state = 'complete'
    try {
      this.#timer?.cancel()
    } catch {
      // A faulty timer must not keep the report back. Its callback would find the shutdown complete.
    }
    const report = Object.freeze({
      kind: 'complete',
      failures: Object.freeze([...this.#failures]),
    })
    this.#events?.hold({ type: 'shutdown.completed', report })
    this.#quiescence.resolve(report)
    if (this.#report === undefined) this.#tell(report)
  }

  /** Can run abort listeners of overdue deadlines, which can use the shutdown. */
  #tell(report: ShutdownReport<Name>): void {
    this.#report = report
    this.#reported.set()
  }

  #names(progress: Participant<Name>['progress']): Name[] {
    return this.#stages
      .flat()
      .filter((participant) => participant.progress === progress)
      .map(({ name }) => name)
  }
}
