import { expect, it } from '@fixture/test-runner'
import {
  nonIdempotent,
  UnsafeRepetitionError,
  definePolicy,
  type Policy,
  compose,
  execute,
  idempotent,
  keyedIdempotent,
  operation,
  start,
} from '../src/index.js'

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

const twice = definePolicy({
  name: 'twice',
  requiresSemantics: true,
  async wrap(_context, next) {
    const first = await next()
    return first.kind === 'success' ? next() : first
  },
})

it('reports missing semantics before a dynamically composed policy can start work', async () => {
  const policies: Policy[] = [twice]
  const pipeline = compose(compose(...policies)).observe()
  let attempts = 0
  const work = () => ++attempts
  const message = /twice.*operation.*semantics/i
  expect(() => pipeline.start(work)).toThrow(message)
  await expect(pipeline.execute(work)).rejects.toThrow(message)
  await expect(pipeline.executeOutcome(work)).rejects.toThrow(message)
  expect(attempts).toBe(0)
})

it('accepts both declarations and checks non-idempotent work before repeating', async () => {
  const pipeline = compose(twice)
  let attempts = 0
  const work = () => ++attempts
  expect(await pipeline.execute(operation(work, idempotent()))).toBe(2)
  const handle = pipeline.start(work, { semantics: idempotent() })
  expect(await handle.outcome).toMatchObject({ kind: 'success', value: 4 })
  const result = await pipeline.executeOutcome(work, { semantics: nonIdempotent() })
  if (result.kind !== 'rejected') throw new Error('Expected unsafe repetition')
  expect(UnsafeRepetitionError.is(result.error)).toBe(true)
  expect(attempts).toBe(5)
})
