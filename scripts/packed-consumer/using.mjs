import { createResource } from '@fixture/alpha/compat'
import { Deadline, Duration } from '@resilience/time'
import { createVirtualClock } from '@resilience/time/testing'
import { createCancellationScope } from '@resilience/cancellation'

export function runUsingScenario() {
  const normal = []
  {
    using resource = createResource(normal, 'using')
    normal.push(resource ? 'body' : 'missing')
  }

  const failure = []
  try {
    {
      using resource = createResource(failure, 'error')
      failure.push(resource ? 'throwing' : 'missing')
      throw new Error('expected')
    }
  } catch (error) {
    failure.push(error instanceof Error ? error.message : String(error))
  }

  const scope = []
  let signal
  {
    // Exercise the installed time peer across the cancellation package boundary.
    const time = createVirtualClock()
    using current = createCancellationScope({
      time,
      deadline: Deadline.after(Duration.seconds(1), time),
    })
    signal = current.signal
    scope.push(signal.aborted)
  }
  scope.push(signal.reason.code)

  return { normal, failure, scope }
}
