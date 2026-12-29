import { Singleflight } from '@resiliencejs/sync'
import type { Workload } from '../harness.ts'
import { sequentialKeys, type SequentialKeysOptions } from '../sequential-keys.ts'

export function flightSequence({
  size,
  create = (): Singleflight<unknown, object> => new Singleflight(),
}: SequentialKeysOptions): Workload {
  return sequentialKeys({
    name: 'flight-sequence',
    description: 'Share work for new keys in sequence beside outstanding keys and a hot one',
    size,
    create,
    hotCalls: 1,
  })
}
