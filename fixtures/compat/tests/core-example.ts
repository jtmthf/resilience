// The example in packages/core/README.md, run on every supported host.
import {
  compose,
  deadline,
  definePolicy,
  Duration,
  exponential,
  fullJitter,
  timeout,
} from '@resilience/core'

const backoff = exponential(Duration.milliseconds(1)).jittered(fullJitter()).limit(2)

const retrying = definePolicy({
  name: 'retrying',
  async wrap({ runtime, signal }, next) {
    const driver = backoff.driver(runtime)
    let outcome = await next()
    while (next.shouldRepeat(outcome, { retryUnknown: true })) {
      const decision = driver.next(undefined)
      if (decision.type === 'stop') break
      await runtime.time.sleep(decision.delay, signal)
      outcome = await next({ attemptType: 'retry' })
    }
    return outcome
  },
})

// Ten seconds in total, including the waits. Each attempt gets its own two seconds.
const pipeline = compose(deadline('10s'), retrying, timeout('2s'))

type Request = (attempt: number, signal: AbortSignal) => string | Promise<string>

export function fetchGreeting(request: Request): Promise<string> {
  return pipeline.execute(({ attempt, signal }) => request(attempt.number, signal), {
    semantics: { kind: 'read-only' },
  })
}
