import { KeyedMutex } from '@resiliencejs/sync'
import type { Workload } from '../harness.ts'
import { sequentialKeys, type KeyedRunner, type SequentialKeysOptions } from '../sequential-keys.ts'

export function createKeyedMutex(): KeyedRunner {
  const mutex = new KeyedMutex<unknown>()
  return {
    get size(): number {
      return mutex.size
    },
    run: (key, work) => mutex.runExclusive(key, work),
  }
}

export function keyedSequence({
  size,
  create = createKeyedMutex,
}: SequentialKeysOptions): Workload {
  return sequentialKeys({
    name: 'keyed-sequence',
    description: 'Lock new keys in sequence beside held keys and one that is used again',
    size,
    create,
    hotCalls: 2,
  })
}
