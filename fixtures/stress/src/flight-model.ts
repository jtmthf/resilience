/** A caller in the model. Its states are those of `models/flight/Singleflight.tla`. */
export interface ModelCaller {
  readonly id: number
  state:
    | { readonly kind: 'joined'; readonly flight: ModelFlight }
    | { readonly kind: 'queued'; readonly flight: ModelFlight }
    | { readonly kind: 'interrupted' }
    | { readonly kind: 'served'; readonly flight: ModelFlight }
}

export interface ModelOutcome {
  readonly kind: 'success' | 'failure'
  readonly value: object
}

/** One execution of the work for a key. */
export interface ModelFlight {
  readonly key: object
  /** The caller whose work runs. */
  readonly starter: ModelCaller
  readonly joined: Set<ModelCaller>
  /** Callers that arrived after everyone had left, and wait for the next flight. */
  readonly queued: Set<ModelCaller>
  abandoned: boolean
  /** Set once the work ends, one microtask before the flight does. */
  outcome: ModelOutcome | undefined
}

/**
 * The rules of singleflight, written apart from the implementation. The property test in
 * `packages/sync` has a model that rescans every caller at each step. This one forgets
 * finished flights, so that it can follow a long run.
 */
export class FlightModel {
  readonly #flights = new Map<object, ModelFlight>()
  readonly #settling: ModelFlight[] = []
  readonly #started: ModelFlight[] = []
  #calls = 0
  #pending = 0

  get size(): number {
    return this.#flights.size
  }

  get pending(): number {
    return this.#pending
  }

  current(key: object): ModelFlight | undefined {
    return this.#flights.get(key)
  }

  /** Flights that started since the last call, in order. */
  takeStarted(): ModelFlight[] {
    return this.#started.splice(0)
  }

  call(key: object): ModelCaller {
    this.#pending += 1
    const id = this.#calls++
    const flight = this.#flights.get(key)
    if (flight === undefined) {
      const caller: ModelCaller = { id, state: { kind: 'interrupted' } }
      this.#start(key, [caller])
      return caller
    }
    const kind = flight.abandoned ? 'queued' : 'joined'
    const caller: ModelCaller = { id, state: { kind, flight } }
    flight[kind].add(caller)
    return caller
  }

  /** Ends a wait. Returns false for a caller that no longer waits. */
  interrupt(caller: ModelCaller): boolean {
    const { state } = caller
    if (state.kind !== 'joined' && state.kind !== 'queued') return false
    const { flight } = state
    flight[state.kind].delete(caller)
    caller.state = { kind: 'interrupted' }
    this.#pending -= 1
    if (flight.joined.size === 0) flight.abandoned = true
    return true
  }

  settle(flight: ModelFlight, outcome: ModelOutcome): void {
    if (flight.outcome !== undefined) throw new Error('The work of a flight ended twice')
    flight.outcome = outcome
    this.#settling.push(flight)
  }

  /** Ends the flights whose work has ended, which happens in the next microtask. */
  finish(): void {
    for (const flight of this.#settling.splice(0)) {
      this.#flights.delete(flight.key)
      for (const caller of flight.joined) caller.state = { kind: 'served', flight }
      this.#pending -= flight.joined.size
      if (flight.queued.size > 0) this.#start(flight.key, [...flight.queued])
    }
  }

  #start(key: object, callers: readonly ModelCaller[]): void {
    const [starter] = callers
    if (starter === undefined) throw new Error('A flight needs a caller')
    const flight: ModelFlight = {
      key,
      starter,
      joined: new Set(callers),
      queued: new Set(),
      abandoned: false,
      outcome: undefined,
    }
    for (const caller of callers) caller.state = { kind: 'joined', flight }
    this.#flights.set(key, flight)
    this.#started.push(flight)
  }
}
