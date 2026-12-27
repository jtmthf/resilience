// The example in packages/core/README.md, run on every supported host.
import { compose, deadline, operation, readOnly, retry, timeout } from '@resilience/core'

// Ten seconds in total, including the waits. Each attempt gets its own two seconds.
const pipeline = compose(deadline('10s'), retry(), timeout('2s'))

type Request = (attempt: number, signal: AbortSignal) => string | Promise<string>

export function fetchGreeting(request: Request): Promise<string> {
  const greeting = operation(({ attempt, signal }) => request(attempt.number, signal), readOnly())
  return pipeline.execute(greeting)
}
