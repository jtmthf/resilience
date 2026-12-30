import type { RandomSource } from '@resiliencejs/schedule'
import { createSeededRandom } from '@resiliencejs/schedule/testing'
import type { FlightContext } from '@resiliencejs/sync'
import { describeValue } from '../describe.ts'
import {
  FlightModel,
  type ModelCaller,
  type ModelFlight,
  type ModelOutcome,
} from '../flight-model.ts'
import {
  createFlights,
  verifyFlights,
  type Flights,
  type FlightWorkloadOptions,
} from '../flights.ts'
import type { Workload, WorkloadReport } from '../harness.ts'
import { createRandomSource, type InterruptionSource } from '../interruption.ts'
import { KeySlots } from '../key-slots.ts'
import { createRetentionProbe, type RetentionProbe } from '../retention.ts'
import { nextTurn, randomInteger } from '../semaphore.ts'
import type { FailureTrace } from '../trace.ts'
import { verifyCoverage, verifyRetained } from '../verify.ts'

/** Stops calls from outgrowing what the work can serve. */
const MAX_PENDING = 512
const TRACKING_INTERVAL = 10

interface Waiting {
  readonly caller: ModelCaller
  readonly source: InterruptionSource
}

/** A call of the work, before it is known which flight it belongs to. */
interface Invocation {
  readonly caller: ModelCaller
  readonly context: FlightContext
  readonly gate: PromiseWithResolvers<object>
}

interface Running extends Invocation {
  readonly flight: ModelFlight
}

/** Applies each transition to the flights and their model, and compares them after every one. */
class TransitionRun {
  readonly #flights: Flights
  readonly #model = new FlightModel()
  readonly #random: RandomSource
  readonly #trace: FailureTrace
  readonly #probe: RetentionProbe
  readonly #keys: KeySlots
  readonly #invocations: Invocation[] = []
  readonly #running: Running[] = []
  #waiting: Waiting[] = []
  #calls = 0
  #ended = 0
  readonly #reached = {
    shared: 0,
    abandoned: 0,
    abandonedByCrowd: 0,
    queued: 0,
    queuedInterrupted: 0,
    replaced: 0,
    stoppedOnRequest: 0,
    endedLate: 0,
  }
  /** Found in a callback, where throwing would not reach the workload. */
  #failure: Error | undefined

  constructor({
    flights,
    random,
    trace,
    probe,
  }: {
    readonly flights: Flights
    readonly random: RandomSource
    readonly trace: FailureTrace
    readonly probe: RetentionProbe
  }) {
    this.#flights = flights
    this.#random = random
    this.#trace = trace
    this.#probe = probe
    this.#keys = new KeySlots({ random, probe })
  }

  get calls(): number {
    return this.#calls
  }

  step(): void {
    const choice = this.#random.next()
    if (choice < 0.5) this.#call()
    else if (choice < 0.65) this.#interruptAny()
    else if (choice < 0.72) this.#abandonAny()
    else this.#settleAny()
    this.#check()
  }

  /** Lets work that has ended finish its flight. */
  async finish(): Promise<void> {
    await Promise.resolve()
    this.#model.finish()
    this.#check()
  }

  /** Fails a run whose random choices missed the states that defects hide in. */
  verifyCoverage(): void {
    verifyCoverage({ reached: this.#reached, trace: this.#trace })
  }

  /** Ends all work, including the work of replacements, until nothing is outstanding. */
  async drain(): Promise<void> {
    while (this.#running.length > 0) {
      while (this.#running.length > 0) this.#settleAny()
      await this.finish()
      await nextTurn()
      this.#check()
    }
    verifyFlights(this.#flights, { size: 0, pending: 0 })
    if (this.#ended !== this.#calls) {
      throw new Error(`Expected ${this.#calls} calls to end, received ${this.#ended}`)
    }
    this.#waiting = []
    this.#keys.clear()
  }

  #call(): void {
    if (this.#model.pending >= MAX_PENDING) return
    const key = this.#keys.pick((candidate) => this.#model.current(candidate) !== undefined)
    const source = createRandomSource(this.#random)
    const cooperative = this.#random.next() < 0.5
    const caller = this.#model.call(key)
    const { state } = caller
    this.#trace.record('call', {
      caller: caller.id,
      state: state.kind,
      source: source.kind,
      cooperative,
    })
    if (state.kind === 'queued') this.#reached.queued += 1
    if (state.kind === 'joined' && this.#joined(state.flight).size > 1) this.#reached.shared += 1
    const wait = this.#flights.run(
      key,
      (context) => this.#invoke({ caller, context, cooperative }),
      source.waitOptions,
    )
    if (this.#calls % TRACKING_INTERVAL === 0) this.#probe.track(wait)
    this.#calls += 1
    this.#waiting.push({ caller, source })
    wait.then(
      (value) => this.#receive({ caller, source, outcome: { kind: 'success', value } }),
      (reason: unknown) => {
        if (typeof reason === 'object' && reason !== null) {
          this.#receive({ caller, source, outcome: { kind: 'failure', value: reason } })
          return
        }
        this.#ended += 1
        source.dispose()
        if (caller.state.kind !== 'interrupted' || reason !== caller.id) {
          this.#fail(`Caller ${caller.id} rejected with ${describeValue(reason)}`)
        }
      },
    )
  }

  #invoke({
    caller,
    context,
    cooperative,
  }: {
    readonly caller: ModelCaller
    readonly context: FlightContext
    readonly cooperative: boolean
  }): Promise<object> {
    const gate = Promise.withResolvers<object>()
    this.#invocations.push({ caller, context, gate })
    if (cooperative) {
      context.signal.addEventListener('abort', () => this.#stopOnRequest(caller), { once: true })
    }
    return gate.promise
  }

  /** Ends cooperative work. Its signal also aborts once its flight has finished, which changes nothing. */
  #stopOnRequest(caller: ModelCaller): void {
    const index = this.#running.findIndex((running) => running.caller === caller)
    if (index === -1) return
    this.#reached.stoppedOnRequest += 1
    this.#settle(index, 'failure')
  }

  #receive({
    caller,
    source,
    outcome,
  }: {
    readonly caller: ModelCaller
    readonly source: InterruptionSource
    readonly outcome: ModelOutcome
  }): void {
    this.#ended += 1
    source.dispose()
    const { id, state } = caller
    if (state.kind !== 'served') {
      this.#fail(`Caller ${id} received an outcome while ${state.kind}`)
      return
    }
    const expected = state.flight.outcome
    if (expected?.kind !== outcome.kind || expected.value !== outcome.value) {
      this.#fail(`Caller ${id} received the outcome of another flight`)
    }
  }

  /** Interrupts a joined or queued caller. Those already served are dropped as they are found. */
  #interruptAny(): void {
    while (this.#waiting.length > 0) {
      const index = randomInteger(this.#random, { min: 0, max: this.#waiting.length - 1 })
      for (const waiting of this.#waiting.splice(index, 1)) {
        if (this.#interrupt(waiting)) return
      }
    }
  }

  /** Interrupts everyone who shares one flight. */
  #abandonAny(): void {
    if (this.#running.length === 0) return
    const index = randomInteger(this.#random, { min: 0, max: this.#running.length - 1 })
    const flight = this.#running[index]?.flight
    // Everyone may have left it already.
    const joined = new Set(flight && this.#joined(flight))
    if (joined.size > 1) this.#reached.abandonedByCrowd += 1
    const leaving = this.#waiting.filter(({ caller }) => joined.has(caller))
    for (const waiting of leaving) {
      this.#interrupt(waiting)
      this.#check()
    }
  }

  #interrupt({ caller, source }: Waiting): boolean {
    const { state } = caller
    if (!this.#model.interrupt(caller)) return false
    this.#trace.record('interrupt', { caller: caller.id, state: state.kind, source: source.kind })
    if (state.kind === 'queued') this.#reached.queuedInterrupted += 1
    if (state.kind === 'joined' && state.flight.state.kind === 'abandoned') {
      this.#reached.abandoned += 1
    }
    // Aborting the signal of cooperative work settles it before this returns.
    source.interrupt(caller.id)
    return true
  }

  #joined({ state }: ModelFlight): ReadonlySet<ModelCaller> {
    return state.kind === 'active' ? state.joined : new Set()
  }

  #settleAny(): void {
    if (this.#running.length === 0) return
    const index = randomInteger(this.#random, { min: 0, max: this.#running.length - 1 })
    if (this.#running[index]?.flight.state.kind === 'abandoned') this.#reached.endedLate += 1
    this.#settle(index, this.#random.next() < 0.5 ? 'success' : 'failure')
  }

  #settle(index: number, kind: ModelOutcome['kind']): void {
    for (const { caller, flight, gate } of this.#running.splice(index, 1)) {
      this.#trace.record('settle', { starter: caller.id, kind, flight: flight.state.kind })
      const value = { starter: caller.id }
      if (caller.id % TRACKING_INTERVAL === 0) this.#probe.track(value)
      this.#model.settle(flight, { kind, value })
      if (kind === 'success') gate.resolve(value)
      else gate.reject(value)
    }
  }

  #fail(message: string): void {
    this.#failure ??= new Error(message)
  }

  #check(): void {
    if (this.#failure !== undefined) throw this.#failure
    this.#checkInvocations()
    this.#checkSignals()
    verifyFlights(this.#flights, this.#model)
  }

  /** Outstanding work must be asked to stop once everyone has left it, and not before. */
  #checkSignals(): void {
    for (const { caller, context, flight } of this.#running) {
      const abandoned = flight.state.kind === 'abandoned'
      if (context.signal.aborted !== abandoned) {
        throw new Error(
          `Expected the signal of the work of caller ${caller.id} to be ${abandoned ? 'aborted' : 'live'}`,
        )
      }
    }
  }

  /** The work of each flight must have run once, when its flight started. */
  #checkInvocations(): void {
    const started = this.#model.takeStarted()
    const invocations = this.#invocations.splice(0)
    if (invocations.length !== started.length) {
      throw new Error(
        `Expected ${started.length} calls of the work, received ${invocations.length}`,
      )
    }
    for (const [index, { flight, starter }] of started.entries()) {
      const invocation = invocations[index]
      if (invocation === undefined || invocation.caller !== starter) {
        throw new Error(
          `Expected the work of caller ${starter.id}, received ${invocation?.caller.id}`,
        )
      }
      // Only a replacement starts with callers that waited for it.
      if (this.#joined(flight).size > 1) this.#reached.replaced += 1
      this.#running.push({ ...invocation, flight })
    }
  }
}

export function flightTransitions({
  size,
  create = createFlights,
}: FlightWorkloadOptions): Workload {
  return {
    name: 'flight-transitions',
    description: 'Compare random calls, departures and late work on many keys with a model',
    minimum: size,
    seed: 185n,
    async run({ seed, trace }): Promise<WorkloadReport> {
      const flights = create()
      const probe = createRetentionProbe()
      const random = createSeededRandom(seed)
      const run = new TransitionRun({ flights, random, trace, probe })
      for (let steps = 1; run.calls < size; steps += 1) {
        run.step()
        if (random.next() < 0.5) await run.finish()
        if (steps % 4_096 === 0) {
          await run.finish()
          await nextTurn()
        }
      }
      const operations = run.calls
      run.verifyCoverage()
      await run.drain()
      trace.record('quiescent', { operations })
      const retained = await verifyRetained({ probe, trace })
      // This also keeps the flights reachable until the count is taken.
      const value = {}
      if ((await flights.run({}, () => value)) !== value) {
        throw new Error('Drained flights returned an earlier outcome')
      }
      verifyFlights(flights, { size: 0, pending: 0 })
      return { operations, retained }
    },
  }
}
