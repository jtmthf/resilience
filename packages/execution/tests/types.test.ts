import { expectTypeOf, it } from 'vitest'
import {
  compose,
  execute,
  executeOutcome,
  type AttemptContext,
  type AttemptSettledEvent,
  type LifecycleEvent,
  type Outcome,
} from '../src/index.js'

it('infers the fulfilled result and narrows each outcome', async () => {
  const work = (context: AttemptContext) =>
    Promise.resolve({ ok: false, id: context.operation.id } as const)
  type Result = { readonly ok: false; readonly id: symbol }
  for (const runner of [{ execute, executeOutcome }, compose()]) {
    expectTypeOf(runner.execute(work)).toEqualTypeOf<Promise<Result>>()
    const outcome = await runner.executeOutcome(work)
    expectTypeOf(outcome).toEqualTypeOf<Outcome<Result>>()
    if (outcome.kind === 'success') {
      expectTypeOf(outcome.value).toEqualTypeOf<Result>()
    } else {
      expectTypeOf(outcome.error).toEqualTypeOf<unknown>()
    }
  }
})

it('narrows lifecycle events by type', () => {
  type Settled = Extract<LifecycleEvent, { type: 'attempt.settled' }>
  expectTypeOf<Settled>().toEqualTypeOf<AttemptSettledEvent>()
  expectTypeOf<Settled['outcome']>().toEqualTypeOf<'success' | 'failure'>()
})
