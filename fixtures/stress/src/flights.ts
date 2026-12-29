import { Singleflight } from '@resiliencejs/sync'

/** The part of a singleflight that the workloads use, so that a test can supply a broken one. */
export type Flights = Pick<Singleflight<object, object>, 'run' | 'size' | 'pending'>

export interface FlightWorkloadOptions {
  readonly size: number
  /** Lets a test supply flights with a known defect. */
  readonly create?: () => Flights
}

export function createFlights(): Flights {
  return new Singleflight<object, object>()
}

export function verifyFlights(
  flights: Flights,
  expected: { readonly size: number; readonly pending: number },
): void {
  const { size, pending } = flights
  if (size !== expected.size || pending !== expected.pending) {
    throw new Error(
      `Expected size=${expected.size} pending=${expected.pending}, received size=${size} pending=${pending}`,
    )
  }
}
