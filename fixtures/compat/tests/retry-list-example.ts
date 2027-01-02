// The retry examples of the next API in packages/policies/README.md.
import {
  allErrors,
  custom,
  policy,
  retry,
  timeout,
  TimeoutError,
  type Policy,
} from '@resiliencejs/policies/next'
import type { DurationInput } from '@resiliencejs/time'

/** The server answered, but not with a result. */
export class HttpError extends Error {
  readonly status: number
  readonly retryAfter: string | undefined

  constructor(status: number, retryAfter?: string) {
    super(`The server answered with ${status}`)
    this.status = status
    this.retryAfter = retryAfter
  }
}

export function loadReport(fetchText: (signal: AbortSignal) => Promise<string>): Promise<string> {
  return retry().run(({ signal }) => fetchText(signal))
}

// Thirty seconds for everything, ten for each of up to five calls.
const payments: Policy = policy(
  timeout('30s'),
  retry({
    retries: 4,
    shouldRetry: (error) => !(error instanceof HttpError) || error.status >= 500,
    delay: (error, attempt) =>
      error instanceof HttpError && error.retryAfter !== undefined
        ? error.retryAfter
        : `${attempt * 10}ms`,
  }),
  timeout('10s'),
)

type Send = (path: string, signal: AbortSignal) => Promise<string>

interface Payments {
  readonly find: (id: string) => Promise<string>
  readonly charge: (id: string) => Promise<string>
}

/** Both share the policy, but a second charge would take the money twice. */
export function paymentsFrom(send: Send): Payments {
  return {
    find: payments.wrap(({ signal }, id: string) => send(`/payments/${id}`, signal)),
    charge: payments.wrap(({ signal }, id: string) => send(`/payments/${id}/charge`, signal), {
      retry: false,
    }),
  }
}

/** Asks again if an answer takes too long, and uses whichever answer comes first. */
export function searchFrom(
  send: Send,
  patience: DurationInput,
): (words: string) => Promise<string> {
  const search = policy(timeout('5s'), retry(), timeout(patience))
  return search.wrap(({ signal }, words: string) => send(`/search/${words}`, signal))
}

/** Never asks for a seat twice at the same time. A slow confirmation still counts. */
export function bookingFrom(
  send: Send,
  patience: DurationInput,
): (seat: string) => Promise<string> {
  const booking = policy(timeout('30s'), retry({ overlap: false }), timeout(patience))
  return booking.wrap(({ signal }, seat: string) => send(`/seats/${seat}/book`, signal))
}

/** What kept failing, if the time for all tries ran out. Otherwise, the error itself. */
export function reasonFor(error: unknown): unknown {
  return TimeoutError.is(error) && 'cause' in error ? error.cause : error
}

/** No supplier could say whether the product is in stock. */
export class StockUnknownError extends Error {
  override readonly name = 'StockUnknownError'
  tries = 0
}

/** Callers see one error of the application, which says how often it was tried. */
export function stockFrom(send: Send): (product: string) => Promise<string> {
  const stock = retry({
    throws: (soFar: StockUnknownError | undefined, error) => {
      const unknown = soFar ?? new StockUnknownError('Could not check the stock')
      unknown.tries += 1
      unknown.cause = error
      return unknown
    },
  })
  return stock.wrap(({ signal }, product: string) => send(`/stock/${product}`, signal))
}

/** Tells what went wrong in each of the last three tries. */
export function importFrom(send: Send): (file: string) => Promise<string> {
  const importing = retry({ retries: 9, delay: '1ms', throws: allErrors({ keep: 3 }) })
  return importing.wrap(({ signal }, file: string) => send(`/imports/${file}`, signal))
}

/** Tries the next address at once after a failure, before the retry outside waits. */
export function nextAddress(): Policy {
  return custom(async (next, { takeRetry }) => {
    try {
      return await next()
    } catch (error) {
      if (!takeRetry()) throw error
      return next()
    }
  })
}
