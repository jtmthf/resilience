/// <reference types="node" />
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { createCancellationScope } from '@resiliencejs/cancellation'
import { expect, it } from 'vitest'
import { AsyncSignal } from '../src/index.js'

setFlagsFromString('--expose-gc')
const collectGarbage = runInNewContext('gc') as () => void

async function countRetained(references: readonly WeakRef<object>[]): Promise<number> {
  // A WeakRef keeps its target alive until the current job ends.
  await new Promise((resolve) => {
    setImmediate(resolve)
  })
  collectGarbage()
  return references.filter((reference) => reference.deref() !== undefined).length
}

it.each(['set', 'interrupt'] as const)(
  'releases waits ended by %s while the signals and scope live on',
  async (ending) => {
    const ready = new AsyncSignal()
    const { signal } = new AbortController()
    const parent = createCancellationScope()
    const wait = () => {
      const scope = createCancellationScope({ parent })
      const pending = ready.wait({ signal, scope: ending === 'set' ? parent : scope })
      // Observe the rejection without keeping the promise.
      pending.catch(() => {})
      return { scope, reference: new WeakRef(pending) }
    }
    const waits = Array.from({ length: 500 }, wait)
    const references = waits.map(({ reference }) => reference)
    expect(await countRetained(references)).toBe(500)

    if (ending === 'set') ready.set()
    for (const { scope } of waits.splice(0)) scope.cancel()
    expect(await countRetained(references)).toBeLessThanOrEqual(2)
    // Keep the owners reachable until the count is taken.
    expect([signal.aborted, parent.signal.aborted]).toEqual([false, false])
    ready.close()
  },
)
