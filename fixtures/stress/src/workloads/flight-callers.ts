import type { RandomSource } from '@resiliencejs/schedule'
import { createSeededRandom } from '@resiliencejs/schedule/testing'
import type { FlightContext } from '@resiliencejs/sync'
import {
  createFlights,
  verifyFlights,
  type Flights,
  type FlightWorkloadOptions,
} from '../flights.ts'
import type { Workload, WorkloadReport } from '../harness.ts'
import { createRandomSource, type InterruptionSource } from '../interruption.ts'
import { createRetentionProbe, type RetentionProbe } from '../retention.ts'
import { nextTurn } from '../semaphore.ts'
import { shuffledIndexes } from '../shuffle.ts'
import type { FailureTrace } from '../trace.ts'
import { verifyRetained } from '../verify.ts'

/** Crowds that join: one each for a success, a failure, an abandoned flight and its replacement. */
const CROWDS = 4

type Outcome =
  | { readonly kind: 'value'; readonly value: object }
  | { readonly kind: 'error'; readonly reason: unknown }

/** One call of the work, which ignores its signal and ends only when the workload says so. */
interface Invocation {
  readonly caller: number
  readonly context: FlightContext
  readonly gate: PromiseWithResolvers<object>
}

interface Caller {
  readonly source: InterruptionSource
  readonly outcome: Promise<Outcome>
}

interface Crowd {
  readonly callers: readonly Caller[]
  /** Callers to interrupt, in order. The rest stay until the work ends. */
  readonly leavers: readonly number[]
  readonly departed: RetentionProbe
}

/** Sends crowds of callers to one key and checks who runs, who leaves and what the others get. */
class CallersRun {
  readonly #flights: Flights
  readonly #size: number
  readonly #random: RandomSource
  readonly #trace: FailureTrace
  readonly #served = createRetentionProbe()
  readonly #key = {}
  readonly #invocations: Invocation[] = []
  #pending = 0

  constructor({
    flights,
    size,
    random,
    trace,
  }: {
    readonly flights: Flights
    readonly size: number
    readonly random: RandomSource
    readonly trace: FailureTrace
  }) {
    this.#flights = flights
    this.#size = size
    this.#random = random
    this.#trace = trace
  }

  /** Half of the callers leave, including the one whose work runs. The others share its outcome. */
  async share(ending: 'success' | 'failure'): Promise<void> {
    const crowd = this.#join('some')
    const invocation = this.#takeInvocation(0)
    await this.#leave(crowd)
    this.#verifySignal(invocation, false)
    // The flight is still live, so it must have let go of the callers that left by itself.
    await verifyRetained({ probe: crowd.departed, trace: this.#trace })
    await this.#finish({ crowd, invocation, ending })
    this.#verify(0)
  }

  /** Everyone leaves work that carries on, and another crowd arrives before it ends. */
  async abandon(ending: 'success' | 'failure'): Promise<void> {
    const abandoned = this.#join('all')
    const old = this.#takeInvocation(0)
    await this.#leave(abandoned, () => this.#verifySignal(old, false))
    this.#verifySignal(old, true)
    await this.#verifyDeparted(abandoned)
    // Work that ignores its signal can run for long, so its flight must not keep them either.
    await verifyRetained({ probe: abandoned.departed, trace: this.#trace })

    const rejoined = this.#join('some')
    this.#verifyNoInvocation()
    await this.#leave(rejoined)
    await verifyRetained({ probe: rejoined.departed, trace: this.#trace })
    this.#verifyNoInvocation()

    this.#trace.record('late', { ending })
    this.#settle(old, ending)
    await nextTurn()
    const fresh = this.#takeInvocation(this.#survivors(rejoined)[0])
    this.#verifySignal(fresh, false)
    this.#verify(1)
    await this.#finish({ crowd: rejoined, invocation: fresh, ending: 'success' })
    this.#verify(0)
  }

  async verifyQuiescent(): Promise<number> {
    this.#verifyNoInvocation()
    const retained = await verifyRetained({ probe: this.#served, trace: this.#trace })
    const value = {}
    const again = await this.#flights.run(this.#key, () => value)
    if (again !== value) throw new Error('A drained key returned an earlier outcome')
    this.#verify(0)
    return retained
  }

  #join(leaving: 'some' | 'all'): Crowd {
    this.#trace.record('join', { callers: this.#size, leaving })
    const order = shuffledIndexes(this.#size, this.#random)
    const leavers =
      leaving === 'all' ? order : order.filter((index, turn) => index === 0 || turn % 2 === 0)
    const leaves = new Set(leavers)
    const departed = createRetentionProbe()
    const callers = Array.from({ length: this.#size }, (_, caller): Caller => {
      const source = createRandomSource(this.#random)
      const wait = this.#flights.run(
        this.#key,
        (context) => {
          const gate = Promise.withResolvers<object>()
          this.#invocations.push({ caller, context, gate })
          return gate.promise
        },
        source.waitOptions,
      )
      const probe = leaves.has(caller) ? departed : this.#served
      probe.track(wait)
      const outcome = wait.then(
        (value): Outcome => ({ kind: 'value', value }),
        (reason: unknown): Outcome => ({ kind: 'error', reason }),
      )
      return { source, outcome }
    })
    this.#pending += this.#size
    this.#verify(1)
    return { callers, leavers, departed }
  }

  async #leave({ callers, leavers }: Crowd, verifyBefore?: () => void): Promise<void> {
    for (const [turn, index] of leavers.entries()) {
      verifyBefore?.()
      const source = callers[index]?.source
      if (source === undefined) throw new Error(`Missing caller ${index}`)
      this.#trace.record('leave', { caller: index, source: source.kind })
      source.interrupt(index)
      this.#pending -= 1
      this.#verify(1)
      if (turn % 1_024 === 1_023) await nextTurn()
    }
  }

  #survivors({ callers, leavers }: Crowd): number[] {
    const left = new Set(leavers)
    return [...callers.keys()].filter((index) => !left.has(index))
  }

  async #finish({
    crowd,
    invocation,
    ending,
  }: {
    readonly crowd: Crowd
    readonly invocation: Invocation
    readonly ending: 'success' | 'failure'
  }): Promise<void> {
    const survivors = this.#survivors(crowd)
    this.#trace.record('finish', { ending, survivors: survivors.length })
    const expected = this.#settle(invocation, ending)
    for (const index of survivors) {
      const outcome = await crowd.callers[index]?.outcome
      const received = outcome?.kind === 'value' ? outcome.value : outcome?.reason
      if (outcome?.kind !== (ending === 'success' ? 'value' : 'error') || received !== expected) {
        throw new Error(`Caller ${index} did not share the ${ending}`)
      }
    }
    this.#pending -= survivors.length
    await this.#verifyDeparted(crowd)
    for (const { source } of crowd.callers) source.dispose()
  }

  async #verifyDeparted({ callers, leavers }: Crowd): Promise<void> {
    for (const index of leavers) {
      const outcome = await callers[index]?.outcome
      if (outcome?.kind !== 'error' || outcome.reason !== index) {
        throw new Error(`Caller ${index} lost the reason that it left for`)
      }
    }
  }

  #settle({ gate }: Invocation, ending: 'success' | 'failure'): object {
    const outcome = { ending }
    if (ending === 'success') gate.resolve(outcome)
    else gate.reject(outcome)
    return outcome
  }

  /** Expects exactly one new call of the work, made for the given caller. */
  #takeInvocation(caller: number | undefined): Invocation {
    const [invocation, ...others] = this.#invocations.splice(0)
    if (invocation === undefined || others.length > 0) {
      throw new Error(`Expected 1 call of the work, received ${invocation ? 1 + others.length : 0}`)
    }
    if (invocation.caller !== caller) {
      throw new Error(`Expected the work of caller ${caller}, received ${invocation.caller}`)
    }
    return invocation
  }

  #verifyNoInvocation(): void {
    const { length } = this.#invocations
    if (length > 0) throw new Error(`Expected no call of the work, received ${length}`)
  }

  #verifySignal({ context }: Invocation, aborted: boolean): void {
    if (context.signal.aborted !== aborted) {
      throw new Error(`Expected the signal of the work to be ${aborted ? 'aborted' : 'live'}`)
    }
  }

  #verify(size: number): void {
    verifyFlights(this.#flights, { size, pending: this.#pending })
  }
}

export function flightCallers({ size, create = createFlights }: FlightWorkloadOptions): Workload {
  return {
    name: 'flight-callers',
    description: 'Share flights between crowds of callers that leave, abandon the work and rejoin',
    minimum: size * CROWDS,
    seed: 185n,
    async run({ seed, trace }): Promise<WorkloadReport> {
      const random = createSeededRandom(seed)
      const run = new CallersRun({ flights: create(), size, random, trace })
      await run.share('success')
      await run.share('failure')
      await run.abandon(random.next() < 0.5 ? 'success' : 'failure')
      return { operations: size * CROWDS, retained: await run.verifyQuiescent() }
    },
  }
}
