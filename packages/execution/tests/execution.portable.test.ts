import { MonotonicInstant } from '@resilience/time'
import { systemClock } from '@resilience/time/system'
import { describe, expect, it } from '@fixture/test-runner'
import { compose, execute, executeOutcome } from '../src/index.js'

for (const [name, runner] of [
  ['standalone', { execute, executeOutcome }],
  ['empty pipeline', compose()],
] as const) {
  describe(name, () => {
    it('preserves a nested business refusal as a successful value', async () => {
      const refusal = { ok: false, error: 'declined' }
      const work = () => Promise.resolve(refusal)
      expect(await runner.execute(work)).toBe(refusal)
      const outcome = await runner.executeOutcome(work)
      expect(outcome.kind).toBe('success')
      if (outcome.kind === 'success') expect(outcome.value).toBe(refusal)
    })
    it('captures and rethrows the original synchronous or asynchronous failure', async () => {
      for (const error of [new Error('offline'), { code: 42 }, undefined]) {
        for (const work of [
          () => {
            throw error
          },
          () => Promise.reject(error),
        ]) {
          const outcome = await runner.executeOutcome(work)
          expect(outcome.kind).toBe('failure')
          if (outcome.kind === 'failure') expect(outcome.error).toBe(error)
          await expect(runner.execute(work)).rejects.toBe(error)
        }
      }
    })
    it('invokes one initial attempt per concurrent operation on the system timeline', async () => {
      const before = systemClock.monotonicNow()
      let calls = 0
      const contexts = await Promise.all(
        [0, 1].map(() =>
          runner.execute((context) => {
            calls++
            return Promise.resolve(context)
          }),
        ),
      )
      const after = systemClock.monotonicNow()
      expect(calls).toBe(2)
      const identities = new Set<symbol>()
      for (const { operation, attempt } of contexts) {
        identities.add(operation.id)
        identities.add(attempt.id)
        expect(attempt.operationId).toBe(operation.id)
        expect(attempt.number).toBe(1)
        expect(attempt.type).toBe('initial')
        expect(MonotonicInstant.compare(before, operation.startedAt)).toBeLessThanOrEqual(0)
        expect(
          MonotonicInstant.compare(operation.startedAt, attempt.startedAt),
        ).toBeLessThanOrEqual(0)
        expect(MonotonicInstant.compare(attempt.startedAt, after)).toBeLessThanOrEqual(0)
      }
      expect(identities.size).toBe(4)
    })
  })
}
