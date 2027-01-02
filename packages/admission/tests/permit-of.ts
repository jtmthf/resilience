import type { Permit } from '@resiliencejs/sync'
import type { AdmissionResult } from '../src/index.js'

/** The permit of a request that the gate must admit. */
export function permitOf(result: AdmissionResult): Permit {
  if (result.kind !== 'admitted') throw new Error(`Expected a permit, not ${result.reason.kind}`)
  return result.permit
}

/** What a gate returns for a refused request. */
export function rejected(kind: string, limit?: string): object {
  return { kind: 'rejected', reason: limit === undefined ? { kind } : { kind, limit } }
}
