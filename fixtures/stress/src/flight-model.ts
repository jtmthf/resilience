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
  state:
    | { readonly kind: 'active'; readonly joined: Set<ModelCaller> }
    /** Everyone left. Callers that arrive now wait for the next flight. */
    | { readonly kind: 'abandoned'; readonly queued: Set<ModelCaller> }
  /** Set once the work ends, one microtask before the flight does. */
  outcome: ModelOutcome | undefined
}

export interface ModelStart {
  readonly flight: ModelFlight
  /** The caller whose work runs. */
  readonly starter: ModelCaller
}

/**
 * The rules of singleflight, written apart from the implementation. The property test in
 * `packages/sync` has a model that rescans every caller at each step. This one forgets
 * finished flights, so that it can follow a long run.
 */
export class FlightModel {
  readonly #flights = new Map<object, ModelFlight>()
  readonly #settling: ModelFlight[] = []
  readonly #started: ModelStart[] = []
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
  takeStarted(): ModelStart[] {
    return this.#started.splice(0)
  }

  call(key: object): ModelCaller {
    this.#pending += 1
    const id = this.#calls++
    const current = this.#flights.get(key)
    const flight = current ?? this.#create(key)
    const { state } = flight
    if (state.kind === 'abandoned') {
      const caller: ModelCaller = { id, state: { kind: 'queued', flight } }
      state.queued.add(caller)
      return caller
    }
    const caller: ModelCaller = { id, state: { kind: 'joined', flight } }
    state.joined.add(caller)
    if (current === undefined) this.#started.push({ flight, starter: caller })
    return caller
  }

  /** Ends a wait. Returns false for a caller that no longer waits. */
  interrupt(caller: ModelCaller): boolean {
    if (caller.state.kind !== 'joined' && caller.state.kind !== 'queued') return false
    const { flight } = caller.state
    caller.state = { kind: 'interrupted' }
    this.#pending -= 1
    if (flight.state.kind === 'abandoned') {
      flight.state.queued.delete(caller)
    } else {
      flight.state.joined.delete(caller)
      if (flight.state.joined.size === 0) flight.state = { kind: 'abandoned', queued: new Set() }
    }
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
      const { key, state } = flight
      this.#flights.delete(key)
      if (state.kind === 'active') {
        for (const caller of state.joined) caller.state = { kind: 'served', flight }
        this.#pending -= state.joined.size
      } else {
        this.#replace(key, state.queued)
      }
    }
  }

  #replace(key: object, queued: ReadonlySet<ModelCaller>): void {
    const [starter] = queued
    if (starter === undefined) return
    const flight = this.#create(key, queued)
    for (const caller of queued) caller.state = { kind: 'joined', flight }
    this.#started.push({ flight, starter })
  }

  #create(key: object, callers?: ReadonlySet<ModelCaller>): ModelFlight {
    const flight: ModelFlight = {
      key,
      state: { kind: 'active', joined: new Set(callers) },
      outcome: undefined,
    }
    this.#flights.set(key, flight)
    return flight
  }
}
