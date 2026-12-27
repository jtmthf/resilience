// The example in packages/policies/README.md, run on every supported host.
import { fixed, readOnly, retry } from '@resilience/core'

export function loadConfig(
  read: (signal: AbortSignal) => Promise<string>,
  shutdown: AbortSignal,
): Promise<string> {
  return retry({ maxAttempts: Infinity, schedule: fixed('1s') }).execute(
    ({ signal }) => read(signal),
    { semantics: readOnly(), signal: shutdown },
  )
}
