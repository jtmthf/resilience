// The retry examples of the next API in packages/policies/README.md.
import { custom, policy, retry, timeout, type Policy } from '@resiliencejs/policies/next'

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
