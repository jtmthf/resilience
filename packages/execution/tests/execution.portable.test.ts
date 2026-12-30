import { createVirtualClock } from '@resiliencejs/time/testing'
import { MonotonicInstant } from '@resiliencejs/time'
import { systemClock } from '@resiliencejs/time/system'
import { describe, expect, it } from '@fixture/test-runner'
import { AttributeKey, Attributes, compose, execute, executeOutcome, start } from '../src/index.js'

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

it('keeps operation names independent of explicit dependencies', async () => {
  const named = await execute((ctx) => ctx.operation, { name: 'checkout' })
  expect(named.name).toBe('checkout')
  expect(named.dependency).toBe(undefined)
  const result = await compose().executeOutcome((ctx) => ctx.operation, { dependency: 'payments' })
  expect(result.kind).toBe('success')
  if (result.kind === 'success') {
    expect(result.value.name).toBe(undefined)
    expect(result.value.dependency).toBe('payments')
  }
})

it('replays concurrent operations with a shared virtual timeline, random stream and IDs', async () => {
  const ids = [Symbol(), Symbol(), Symbol(), Symbol()]
  const key = new AttributeKey<number>('index')
  function replay() {
    const random = {
      sample: 0,
      next() {
        return (this.sample += 0.25)
      },
    }
    const time = createVirtualClock()
    const runtime = new (class {
      readonly #remaining = [...ids]
      readonly time = time
      readonly random = random
      generateId() {
        const id = this.#remaining.shift()
        if (!id) throw new Error('Unexpected ID request')
        return id
      }
    })()
    return Promise.all(
      [0, 1].map((index) =>
        compose().execute(
          async (ctx) => {
            const local = ctx.withAttribute(key, index)
            await Promise.resolve()
            return [
              local.attributes.get(key),
              ctx.operation.id,
              ctx.attempt.id,
              ctx.operation.startedAt.nanoseconds,
              ctx.attempt.startedAt.nanoseconds,
              ctx.runtime.random.next(),
            ]
          },
          { runtime },
        ),
      ),
    )
  }
  const expected = [
    [0, ids[0], ids[1], 0n, 0n, 0.25],
    [1, ids[2], ids[3], 0n, 0n, 0.5],
  ]
  expect(await replay()).toEqual(expected)
  expect(await replay()).toEqual(expected)
})

it('isolates sibling attributes while preserving identities and shared references', async () => {
  const label = new AttributeKey<string>('label')
  const counter = new AttributeKey<{ count: number }>('label')
  const value = { count: 0 }
  const attributes = new Attributes().with(counter, value)
  const root = await execute((ctx) => ctx, { attributes })
  const branches = await Promise.all(
    ['left', 'right'].map(async (name) => {
      const branch = root.withAttribute(label, name)
      await Promise.resolve()
      expect(branch.operation).toBe(root.operation)
      expect(branch.attempt).toBe(root.attempt)
      expect(branch.runtime).toBe(root.runtime)
      expect(branch.attributes.get(counter)).toBe(value)
      expect(Reflect.set(branch, 'operation', {})).toBe(false)
      expect(Reflect.set(branch.attempt, 'id', Symbol())).toBe(false)
      expect(Reflect.set(branch.operation, 'id', Symbol())).toBe(false)
      return branch.attributes.get(label)
    }),
  )
  value.count++
  expect(root.attributes.get(counter)?.count).toBe(1)
  expect(root.attributes.get(label)).toBe(undefined)
  expect(branches).toEqual(['left', 'right'])
})

it('exposes every member of a handle through a proxy', async () => {
  const handle = start(() => Promise.resolve('value'))
  const wrapped = new Proxy(handle, {})
  expect(wrapped.operationId).toBe(handle.operationId)
  expect(wrapped.outstandingWork).toBe(1)
  expect(wrapped.quiescence).toBe(handle.quiescence)
  expect(wrapped.outcome).toBe(handle.outcome)
  await handle.quiescence
})
