// The time limit examples in packages/policies/README.md.
import {
  custom,
  policy,
  timeout,
  TimeoutError,
  type Policy,
  type WrappedFunction,
} from '@resiliencejs/policies/next'

// Thirty seconds for everything, ten for each time that the work runs.
const shared = policy(timeout('30s'), timeout('10s'))

interface Customer {
  readonly id: string
  readonly name: string
}

type Fetch = (path: string, signal: AbortSignal) => Promise<Customer>

/** Gives one function a shorter limit than the policy it shares. */
export function customerLoader(fetchJson: Fetch): WrappedFunction<[id: string], Customer> {
  return policy(shared, timeout('2s')).wrap(({ signal }, id: string) =>
    fetchJson(`/customers/${id}`, signal),
  )
}

export async function nameOf(load: (id: string) => Promise<Customer>, id: string): Promise<string> {
  try {
    return (await load(id)).name
  } catch (error) {
    if (TimeoutError.is(error)) return 'unknown'
    throw error
  }
}

/** Counts the calls that run, including those that timed out and have yet to stop. */
export function counting(): { readonly step: Policy; readonly running: () => number } {
  let running = 0
  return {
    step: custom((next) => {
      running += 1
      const { result, stopped } = next.start()
      void stopped.then(() => {
        running -= 1
      })
      return result
    }),
    running: () => running,
  }
}
