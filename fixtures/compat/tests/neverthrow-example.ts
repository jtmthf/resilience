// The example in packages/neverthrow/README.md, run on every supported host.
import { compose, deadline, readOnly, retry, timeout } from '@resiliencejs/core'
import { ExhaustedError, executeResult, TimedOutError } from '@resiliencejs/neverthrow'
import type { ResultAsync } from 'neverthrow'

export interface User {
  readonly name: string
}

type LoadError = { readonly kind: 'not-found' } | { readonly kind: 'unavailable' }

const pipeline = compose(deadline('10s'), retry(), timeout('2s'))

export async function greet(
  load: (signal: AbortSignal) => ResultAsync<User, LoadError>,
): Promise<string> {
  const result = await executeResult(({ signal }) => load(signal), {
    pipeline,
    semantics: readOnly(),
    retryable: (error) => error.kind === 'unavailable',
  })
  return result.match(
    (user) => `Hello, ${user.name}`,
    (error) => {
      if (TimedOutError.is(error)) return 'That took too long'
      if (ExhaustedError.is(error)) return 'Try again later'
      return 'kind' in error ? 'Who is that?' : 'Something went wrong'
    },
  )
}
