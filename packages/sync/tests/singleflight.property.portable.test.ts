import {
  array,
  assert,
  boolean,
  constant,
  constantFrom,
  nat,
  oneof,
  property,
  record,
} from 'fast-check'
import { expect, it } from '@fixture/test-runner'
import { Singleflight } from '../src/index.js'
import { interruption } from './interruption-source.js'

const KEYS = ['a', 'b', 'c'] as const
type Key = (typeof KEYS)[number]

interface ModelFlight {
  readonly key: Key
  state:
    | { readonly kind: 'live'; readonly cancelled: boolean }
    | { readonly kind: 'settled'; readonly cancelled: boolean; readonly fails: boolean }
    | { readonly kind: 'finished'; readonly fails: boolean }
}

interface ModelCaller {
  readonly key: Key
  readonly source: number
  state:
    | { readonly kind: 'joined'; readonly flight: ModelFlight }
    | { readonly kind: 'queued' }
    | { readonly kind: 'interrupted' }
    | { readonly kind: 'served'; readonly flight: ModelFlight }
}

/** The checked rules without a map. Abandoned work keeps its key until it finishes. */
class Model {
  readonly flights: ModelFlight[] = []
  readonly callers: ModelCaller[] = []
  readonly #settling: ModelFlight[] = []

  live(key: Key): ModelFlight | undefined {
    return this.flights.find((flight) => flight.key === key && flight.state.kind !== 'finished')
  }

  joined(flight: ModelFlight): readonly ModelCaller[] {
    return this.callers.filter(
      (caller) => caller.state.kind === 'joined' && caller.state.flight === flight,
    )
  }

  run(key: Key, source: number): ModelCaller {
    const existing = this.live(key)
    let caller: ModelCaller
    if (existing === undefined) {
      const flight: ModelFlight = { key, state: { kind: 'live', cancelled: false } }
      this.flights.push(flight)
      caller = { key, source, state: { kind: 'joined', flight } }
    } else if (existing.state.kind !== 'finished' && existing.state.cancelled) {
      caller = { key, source, state: { kind: 'queued' } }
    } else {
      caller = { key, source, state: { kind: 'joined', flight: existing } }
    }
    this.callers.push(caller)
    return caller
  }

  interrupt(source: number): void {
    for (const caller of this.callers) {
      if (caller.source !== source) continue
      if (caller.state.kind === 'joined' || caller.state.kind === 'queued') {
        caller.state = { kind: 'interrupted' }
      }
    }
    for (const flight of this.flights) {
      const state = flight.state
      if (state.kind === 'finished' || state.cancelled) continue
      if (this.joined(flight).length > 0) continue
      flight.state =
        state.kind === 'live'
          ? { kind: 'live', cancelled: true }
          : { kind: 'settled', cancelled: true, fails: state.fails }
    }
  }

  settle(key: Key, fails: boolean): void {
    const flight = this.live(key)
    if (flight?.state.kind !== 'live') return
    flight.state = { kind: 'settled', cancelled: flight.state.cancelled, fails }
    this.#settling.push(flight)
  }

  /** The turn after work settles frees its key, serves its callers and starts fresh flights. */
  finish(): void {
    for (const flight of this.#settling.splice(0)) {
      const state = flight.state
      if (state.kind !== 'settled') continue
      flight.state = { kind: 'finished', fails: state.fails }
      for (const caller of this.callers) {
        if (caller.state.kind === 'joined' && caller.state.flight === flight) {
          caller.state = { kind: 'served', flight }
        }
      }
      const queued = this.callers.filter(
        (caller) => caller.state.kind === 'queued' && caller.key === flight.key,
      )
      if (queued.length === 0) continue
      const next: ModelFlight = { key: flight.key, state: { kind: 'live', cancelled: false } }
      this.flights.push(next)
      for (const caller of queued) caller.state = { kind: 'joined', flight: next }
    }
  }
}

/** What a caller saw. */
type Observed =
  | { readonly state: 'interrupted' }
  | { readonly state: 'served'; readonly fails: boolean; readonly value: unknown }

/** The work of one flight, which the test settles. */
interface Work {
  readonly key: Key
  readonly signal: AbortSignal
  readonly gate: PromiseWithResolvers<object>
  /** The result or error, so that sharing either is visible by reference. */
  readonly outcome: object
}

// NoOverlap, KeyKept, NoFinishedFlight, NoStrandedCaller, Undisturbed,
// AbandonedStops and Served.
it(
  'follows the checked model in any microtask',
  async () => {
    const key = constantFrom(...KEYS)
    const action = oneof(
      { weight: 6, arbitrary: record({ type: constant('run'), key, source: nat(3) }) },
      { weight: 3, arbitrary: record({ type: constant('interrupt'), source: nat(3) }) },
      { weight: 4, arbitrary: record({ type: constant('settle'), key, fails: boolean() }) },
      { weight: 5, arbitrary: record({ type: constant('microtask') }) },
    )
    await assert(
      property(array(action, { minLength: 5, maxLength: 60 }), async (actions) => {
        const flights = new Singleflight<Key, object>()
        const model = new Model()
        const kinds = ['signal', 'scope', 'signal', 'scope'] as const
        const sources = kinds.map(interruption)
        const works: Work[] = []
        const outcomes = new Map<ModelCaller, Observed>()

        const check = () => {
          // The work of each flight ran once, when its flight started.
          expect(works.map((work) => work.key)).toEqual(model.flights.map((flight) => flight.key))
          expect(works.map(({ signal }) => signal.aborted)).toEqual(
            model.flights.map(({ state }) => state.kind === 'finished' || state.cancelled),
          )
          expect(flights.size).toBe(
            new Set(
              model.flights
                .filter((flight) => flight.state.kind !== 'finished')
                .map((flight) => flight.key),
            ).size,
          )
          expect(flights.pending).toBe(
            model.callers.filter(
              (caller) => caller.state.kind === 'joined' || caller.state.kind === 'queued',
            ).length,
          )
        }

        const settle = (settled: Key, fails: boolean) => {
          const flight = model.live(settled)
          if (flight?.state.kind !== 'live') return
          model.settle(settled, fails)
          const work = works[model.flights.indexOf(flight)]
          if (fails) work?.gate.reject(work.outcome)
          else work?.gate.resolve(work.outcome)
        }
        const microtask = async () => {
          await Promise.resolve()
          model.finish()
          check()
        }

        for (const step of actions) {
          if (step.type === 'run') {
            const caller = model.run(step.key, step.source)
            const work = ({ signal }: { readonly signal: AbortSignal }) => {
              const gate = Promise.withResolvers<object>()
              works.push({ key: step.key, signal, gate, outcome: {} })
              return gate.promise
            }
            flights.run(step.key, work, sources[step.source]?.options).then(
              (value) => outcomes.set(caller, { state: 'served', fails: false, value }),
              (value: unknown) =>
                outcomes.set(
                  caller,
                  value === 'interrupted'
                    ? { state: 'interrupted' }
                    : { state: 'served', fails: true, value },
                ),
            )
          } else if (step.type === 'interrupt') {
            sources[step.source]?.interrupt('interrupted')
            sources[step.source] = interruption(kinds[step.source] ?? 'signal')
            model.interrupt(step.source)
          } else if (step.type === 'settle') {
            settle(step.key, step.fails)
          } else {
            await microtask()
          }
          check()
        }

        // Every wait ends once the work and any replacements finish.
        const limit = actions.length * 2 + 10
        for (let turn = 0; turn < limit; turn++) {
          for (const each of KEYS) settle(each, false)
          await microtask()
          const open =
            model.callers.some(
              (caller) => caller.state.kind === 'joined' || caller.state.kind === 'queued',
            ) || model.flights.some((flight) => flight.state.kind !== 'finished')
          if (!open) break
        }
        check()
        for (const caller of model.callers) {
          const outcome = outcomes.get(caller)
          const { state } = caller
          expect(outcome?.state).toBe(state.kind)
          if (outcome?.state !== 'served' || state.kind !== 'served') continue
          const flight = state.flight
          const flightState = flight.state
          if (flightState.kind !== 'finished') {
            throw new Error('Expected a served caller to have a finished flight')
          }
          expect(outcome.fails).toBe(flightState.fails)
          expect(outcome.value).toBe(works[model.flights.indexOf(flight)]?.outcome)
        }
      }),
      { numRuns: 1_000 },
    )
  },
  // These runs can exceed the default five seconds on a busy CI runner.
  30_000,
)
