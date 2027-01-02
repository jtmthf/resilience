import { timeout } from '@resiliencejs/policies/next'
import { Duration } from '@resiliencejs/time'

/** Shares one deadline between calls. Each gets only the time that is left. */
export function withinBudget(deadline: number) {
  return timeout(() => Duration.milliseconds(Math.max(0, Math.ceil(deadline - performance.now()))))
}
