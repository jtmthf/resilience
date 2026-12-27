// The retry exhaustion example in packages/policies/README.md.
import { aggregateErrors, immediate, readOnly, retry } from '@resilience/core'

export function readReplica(load: () => string): Promise<string> {
  const policy = retry({ schedule: immediate(), exhaustion: aggregateErrors() })
  return policy.execute(load, { semantics: readOnly() })
}
