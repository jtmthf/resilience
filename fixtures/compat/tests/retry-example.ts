// The retry examples in packages/policies/README.md.
import { aggregateErrors, fixed, immediate, readOnly, retry } from '@resiliencejs/core'

export function readReplica(load: () => string): Promise<string> {
  const policy = retry({ schedule: immediate(), exhaustion: aggregateErrors() })
  return policy.execute(load, { semantics: readOnly() })
}

export function loadConfig(
  read: (signal: AbortSignal) => Promise<string>,
  shutdown: AbortSignal,
): Promise<string> {
  return retry({ maxAttempts: Infinity, schedule: fixed('1s') }).execute(
    ({ signal }) => read(signal),
    { semantics: readOnly(), signal: shutdown },
  )
}
