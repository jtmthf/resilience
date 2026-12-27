// The example in packages/policies/README.md, run on every supported host.
import {
  compose,
  deadline,
  keyedIdempotent,
  retry,
  timeout,
  type ExecutionOptions,
} from '@resiliencejs/core'

// Thirty seconds in total. A payment that outlives its own five seconds might still
// succeed, so wait for its result before deciding whether to submit again.
const pipeline = compose(deadline('30s'), retry({ onOutstanding: 'wait' }), timeout('5s'))

interface Payment {
  readonly orderId: string
  readonly submit: (key: string, signal: AbortSignal) => Promise<string>
}

export function pay(
  { orderId, submit }: Payment,
  { runtime }: Pick<ExecutionOptions, 'runtime'> = {},
): Promise<string> {
  return pipeline.execute(({ signal }) => submit(orderId, signal), {
    semantics: keyedIdempotent(orderId),
    runtime,
  })
}
