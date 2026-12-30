import { Singleflight, type FlightContext, type WaitOptions } from '@resiliencejs/sync'
import { describe, expect, it } from 'vitest'
import type { Flights } from '../src/flights.ts'
import { executeWorkload } from '../src/harness.ts'
import type { KeyedRunner } from '../src/sequential-keys.ts'
import { flightCallers } from '../src/workloads/flight-callers.ts'
import { flightSequence } from '../src/workloads/flight-sequence.ts'
import { flightTransitions } from '../src/workloads/flight-transitions.ts'
import { expectReplayedFailure } from './expect-replayed-failure.ts'
import './expose-gc.ts'
import { RecordingRunner } from './recording-runner.ts'

/** Remembers the outcome of every key, as a cache does. */
class CachedFlights implements KeyedRunner {
  readonly #flights = new Singleflight<unknown, object>()
  readonly #outcomes = new Map<unknown, Promise<object>>()

  get size(): number {
    return this.#flights.size
  }

  run(key: unknown, work: () => Promise<object>): Promise<object> {
    const outcome = this.#outcomes.get(key) ?? this.#flights.run(key, work)
    this.#outcomes.set(key, outcome)
    return outcome
  }
}

describe('flight sequence', () => {
  it('passes when every key is forgotten once its work finishes', async () => {
    const result = await executeWorkload(flightSequence({ size: 2_000 }), { seed: 0n })
    expect(result.output).toMatch(/^PASS flight-sequence seed=0 operations=2000 retained=\d+$/)
  })

  it('reports flights that keep their outcomes, and replays it', async () => {
    await expectReplayedFailure(
      flightSequence({ size: 2_000, create: () => new CachedFlights() }),
      /Expected 65 active keys, received 64/,
    )
  })

  it('reports flights that keep a record of each call, and replays it', async () => {
    await expectReplayedFailure(
      flightSequence({ size: 20_000, create: () => new RecordingRunner(new Singleflight()) }),
      /The heap grew by more than \d+ bytes/,
    )
  })
})

type Work = (context: FlightContext) => object | PromiseLike<object>

/** Forgets the interruption sources of every tenth caller. */
class DeafFlights extends Singleflight<object, object> {
  #calls = 0

  // oxlint-disable-next-line max-params -- overrides the public signature
  override run(key: object, work: Work, options?: WaitOptions): Promise<object> {
    this.#calls += 1
    return super.run(key, work, this.#calls % 10 === 0 ? undefined : options)
  }
}

/** Keeps every wait it ever returned. */
class HoardingFlights extends Singleflight<object, object> {
  readonly #waits: Promise<object>[] = []

  // oxlint-disable-next-line max-params -- overrides the public signature
  override run(key: object, work: Work, options?: WaitOptions): Promise<object> {
    const wait = super.run(key, work, options)
    this.#waits.push(wait)
    return wait
  }
}

/** Keeps the waits for a key until its next flight starts. */
class LingeringFlights extends Singleflight<object, object> {
  #waits: Promise<object>[] = []

  // oxlint-disable-next-line max-params -- overrides the public signature
  override run(key: object, work: Work, options?: WaitOptions): Promise<object> {
    if (this.pending === 0) this.#waits = []
    const wait = super.run(key, work, options)
    this.#waits.push(wait)
    return wait
  }
}

/** Frees a key when its last caller leaves, so that new work overlaps the abandoned work. */
class OverlappingFlights implements Flights {
  readonly #flights = new Singleflight<object, object>()
  readonly #current = new Map<object, { readonly generation: object; callers: number }>()

  get size(): number {
    return this.#current.size
  }

  get pending(): number {
    return this.#flights.pending
  }

  // oxlint-disable-next-line max-params -- matches the public signature
  run(key: object, work: Work, options?: WaitOptions): Promise<object> {
    const current = this.#current.get(key) ?? { generation: {}, callers: 0 }
    this.#current.set(key, current)
    current.callers += 1
    const leave = (): void => {
      current.callers -= 1
      if (current.callers === 0) this.#current.delete(key)
    }
    const wait = this.#flights.run(current.generation, work, options)
    wait.then(leave, leave)
    return wait
  }
}

/** Runs the work of every caller. */
class UnsharedFlights extends Singleflight<object, object> {
  // oxlint-disable-next-line max-params -- overrides the public signature
  override run(key: object, work: Work, options?: WaitOptions): Promise<object> {
    const context: FlightContext = { signal: new AbortController().signal }
    const outcome = Promise.resolve(work(context))
    return super.run(key, () => outcome, options)
  }
}

describe('flight callers', () => {
  it('passes when each crowd shares one call of the work', async () => {
    const result = await executeWorkload(flightCallers({ size: 1_000 }), { seed: 185n })
    expect(result.output).toMatch(/^PASS flight-callers seed=185 operations=4000 retained=\d+$/)
  })

  it.each([
    { defect: 'keep an interrupted caller', Defective: DeafFlights, message: /Expected size=1 pe/ },
    { defect: 'retain their waits', Defective: HoardingFlights, message: /Retained \d+ tracked/ },
    { defect: 'retain an abandoned crowd', Defective: LingeringFlights, message: /Retained \d+ t/ },
    { defect: 'free an abandoned key', Defective: OverlappingFlights, message: /Expected no call/ },
    { defect: 'run all the work', Defective: UnsharedFlights, message: /1 call of the work, r/ },
  ])('reports flights that $defect, and replays it', async ({ Defective, message }) => {
    await expectReplayedFailure(
      flightCallers({ size: 1_000, create: () => new Defective() }),
      message,
    )
  })
})

/** Joins callers to abandoned work, because a caller of its own never leaves. */
class InheritingFlights implements Flights {
  readonly #flights = new Singleflight<object, object>()
  readonly #kept = new Set<object>()

  get size(): number {
    return this.#flights.size
  }

  get pending(): number {
    return this.#flights.pending - this.#kept.size
  }

  // oxlint-disable-next-line max-params -- matches the public signature
  run(key: object, work: Work, options?: WaitOptions): Promise<object> {
    if (!this.#kept.has(key)) {
      this.#kept.add(key)
      const forget = (): void => {
        this.#kept.delete(key)
      }
      const keep = (context: FlightContext): Promise<object> => {
        const outcome = Promise.resolve(work(context))
        // Runs just before the flight finishes, so that the count stays right.
        outcome.then(forget, forget)
        return outcome
      }
      this.#flights.run(key, keep).catch(() => {})
    }
    return this.#flights.run(key, work, options)
  }
}

describe('flight transitions', () => {
  it('passes when the flights follow the model', async () => {
    const result = await executeWorkload(flightTransitions({ size: 5_000 }), { seed: 185n })
    expect(result.output).toMatch(/^PASS flight-transitions seed=185 operations=5000 retained=\d+$/)
  })

  it.each([
    { defect: 'keep an interrupted caller', Defective: DeafFlights, message: /Expected (size|th)/ },
    { defect: 'retain their waits', Defective: HoardingFlights, message: /Retained \d+ tracked/ },
    {
      defect: 'free an abandoned key',
      Defective: OverlappingFlights,
      message: /Expected (size|\d+ calls)/,
    },
    { defect: 'run all the work', Defective: UnsharedFlights, message: /Expected 0 calls/ },
    { defect: 'inherit abandoned work', Defective: InheritingFlights, message: /to be aborted/ },
  ])('reports flights that $defect, and replays it', async ({ Defective, message }) => {
    await expectReplayedFailure(
      flightTransitions({ size: 5_000, create: () => new Defective() }),
      message,
    )
  })
})
