import { expect, it } from '@fixture/test-runner'
import { compose, execute, idempotent, keyedIdempotent, operation, start } from '../src/index.js'

it('reuses a snapshot of the declaration across independent logical operations', async () => {
  const semantics = { ...keyedIdempotent('order-1') }
  const work = operation(async (context) => context.operation, semantics)
  semantics.key = 'changed'

  const first = start(work)
  const second = compose().executeOutcome(work, {
    semantics: keyedIdempotent('order-1', { concurrencySafe: false }),
  })
  const [left, right] = await Promise.all([first.outcome, second])
  if (left.kind !== 'success' || right.kind !== 'success') {
    throw new Error('Expected both operations to succeed')
  }
  expect(left.value.id).not.toBe(right.value.id)
  expect(left.value.semantics).toMatchObject({ kind: 'keyed-idempotent', key: 'order-1' })
  expect(right.value.semantics).toEqual(left.value.semantics)
  const repeated = await execute(work)
  expect(repeated.id).not.toBe(left.value.id)
  expect(repeated.id).not.toBe(right.value.id)
  expect(repeated.semantics).toEqual(left.value.semantics)
})

it('rejects conflicting overrides before invoking work', async () => {
  const work = operation(() => {
    throw new Error('Unexpected invocation')
  }, keyedIdempotent('order-1'))

  for (const semantics of [
    keyedIdempotent('other'),
    keyedIdempotent('order-1', { concurrencySafe: true }),
    idempotent(),
  ]) {
    await expect(execute(work, { semantics })).rejects.toThrow('conflict')
  }
})

it('accepts classifiers and cancellation for bound work', async () => {
  const work = operation(() => 'receipt', keyedIdempotent('order-1'))
  const controller = new AbortController()
  const options = {
    signal: controller.signal,
    classifiers: [() => ({ retryability: 'retryable' as const })],
  }
  const completed = await compose().executeOutcome(work, options)
  expect(completed.classification.retryability).toBe('retryable')

  controller.abort('caller cancelled')
  const cancelled = await compose().executeOutcome(work, options)
  expect(cancelled.kind).toBe('cancelled')
})
