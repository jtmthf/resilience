// A conditional fallback compiled against the ordered policy API.
import {
  fallback,
  policy,
  timeout,
  TimeoutError,
  type WrappedFunction,
} from '@resiliencejs/policies/next'

interface Customer {
  readonly id: string
  readonly name: string
}

export function customerLookup(
  fetchCustomer: (id: string, signal: AbortSignal) => Promise<Customer>,
): WrappedFunction<[id: string], Customer | null> {
  return policy(
    fallback((error) => {
      if (TimeoutError.is(error)) return null
      throw error
    }),
    timeout('1s'),
  ).wrap(({ signal }, id: string) => fetchCustomer(id, signal))
}
