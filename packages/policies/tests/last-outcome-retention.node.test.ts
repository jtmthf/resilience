/// <reference types="node" />
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { compose, readOnly, RepetitionTimeoutError } from '@resiliencejs/execution'
import { fixed } from '@resiliencejs/schedule'
import { Duration } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'
import { expect, it } from 'vitest'
import { deadline, poll, retry, timeout } from '../src/index.js'

setFlagsFromString('--expose-gc')
// An optimizing compiler can hold on to values that it saw while it compiled.
setFlagsFromString('--no-opt')
setFlagsFromString('--no-maglev')
const collectGarbage = runInNewContext('gc') as () => void

const CALLS = 500
// Every pipeline must reach CALLS before this, or the test never ends. The nested
// retries are the slowest, at about 11 minutes.
const DEADLINE = Duration.minutes(15)
const schedule = fixed('1s')
const endless = { maxAttempts: Infinity, schedule }

it('retains only the latest outcomes however long a retry or poll runs', async () => {
  for (const { fails, repeating } of [
    { fails: true, repeating: retry(endless) },
    {
      fails: false,
      repeating: poll({ until: () => false, maxObservations: Infinity, schedule }),
    },
    // Every timeout of the inner retry is itself an outcome of the outer one.
    { fails: true, repeating: compose(retry(endless), timeout('3s'), retry(endless)) },
  ]) {
    const time = createVirtualClock()
    const references: WeakRef<object>[] = []
    const result = compose(deadline(DEADLINE), repeating).executeOutcome(
      async () => {
        const value = new Error('result')
        references.push(new WeakRef(value))
        if (fails) throw value
        return value
      },
      { semantics: readOnly(), runtime: { time } },
    )
    while (references.length < CALLS) await time.advanceByAsync(Duration.seconds(1))
    // A WeakRef keeps its target alive until the current job ends.
    await new Promise((resolve) => {
      setImmediate(resolve)
    })
    collectGarbage()
    const retained = references.filter((reference) => reference.deref() !== undefined).length
    // One for each nested policy, and those that the kernel can still report.
    expect(retained).toBeGreaterThan(0)
    expect(retained).toBeLessThanOrEqual(4)
    await time.advanceByAsync(DEADLINE)
    const outcome = await result
    expect(outcome.kind === 'timeout' && RepetitionTimeoutError.is(outcome.error)).toBe(true)
  }
}, 30_000)
