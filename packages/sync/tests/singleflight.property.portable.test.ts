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

/** A flight in `models/flight/Singleflight.tla`. `settled` work has yet to reach its flight. */
interface ModelFlight {
  readonly key: Key
  state: 'live' | 'settled' | 'finished'
  fails: boolean
}

interface ModelCaller {
  readonly flight: ModelFlight
  readonly source: number
  state: 'joined' | 'interrupted' | 'served'
}

/** The checked rules without a map, for the case where a departure never cancels the work. */
class Model {
  readonly flights: ModelFlight[] = []
  readonly callers: ModelCaller[] = []

  live(key: Key): ModelFlight | undefined {
    return this.flights.find((flight) => flight.key === key && flight.state !== 'finished')
  }

  run(key: Key, source: number): ModelCaller {
    let flight = this.live(key)
    if (!flight) {
      flight = { key, state: 'live', fails: false }
      this.flights.push(flight)
    }
    const caller: ModelCaller = { flight, source, state: 'joined' }
    this.callers.push(caller)
    return caller
  }

  interrupt(source: number): void {
    for (const caller of this.callers) {
      if (caller.source === source && caller.state === 'joined') caller.state = 'interrupted'
    }
  }

  /** The turn after work settles frees its key and serves its callers. */
  finish(): void {
    for (const flight of this.flights) if (flight.state === 'settled') flight.state = 'finished'
    for (const caller of this.callers) {
      if (caller.state === 'joined' && caller.flight.state === 'finished') caller.state = 'served'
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

// NoOverlap, KeyKept, NoFinishedFlight, NoStrandedCaller, Undisturbed and Served.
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

        const settle = (settled: Key, fails: boolean) => {
          const flight = model.live(settled)
          if (flight?.state !== 'live') return
          flight.state = 'settled'
          flight.fails = fails
          const work = works[model.flights.indexOf(flight)]
          if (fails) work?.gate.reject(work.outcome)
          else work?.gate.resolve(work.outcome)
        }
        const check = () => {
          // The work of each flight ran once, when its first caller arrived.
          expect(works.map((work) => work.key)).toEqual(model.flights.map((flight) => flight.key))
          expect(works.map(({ signal }) => signal.aborted)).toEqual(
            model.flights.map(({ state }) => state === 'finished'),
          )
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

        // Every wait ends once the work does.
        for (const each of KEYS) settle(each, false)
        for (let turn = 0; turn < 4; turn++) await microtask()
        for (const caller of model.callers) {
          const { state, flight } = caller
          const outcome = outcomes.get(caller)
          expect(outcome?.state).toBe(state)
          if (outcome?.state !== 'served') continue
          expect(outcome.fails).toBe(flight.fails)
          expect(outcome.value).toBe(works[model.flights.indexOf(flight)]?.outcome)
        }
      }),
      { numRuns: 1_000 },
    )
  },
  // These runs can exceed the default five seconds on a busy CI runner.
  30_000,
)
