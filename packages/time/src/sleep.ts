import { createSubscriber } from '@resiliencejs/subscription'
import type { Duration } from './duration.js'
import type { Sleeper, TimerHandle } from './timers.js'

const onExternalAbort = createSubscriber<() => void>((handlers) => {
  for (const handle of handlers) handle()
})

/**
 * Builds a sleep over one-shot scheduling. A schedule that can fail after it
 * returns reports that failure through `onError`.
 */
export function createSleep(
  schedule: (
    delay: Duration,
    handlers: { callback: () => void; onError: (error: unknown) => void },
  ) => TimerHandle,
): Sleeper['sleep'] {
  return function sleep(delay: Duration, input?: AbortSignal): Promise<void> {
    if (input?.aborted === true) return Promise.reject(input.reason)
    return new Promise<void>((resolve, reject) => {
      let detach: (() => void) | undefined
      const timer = schedule(delay, {
        callback() {
          detach?.()
          // The input's own listeners run before its subscribers and may deliver this timer.
          if (input?.aborted === true) reject(input.reason)
          else resolve()
        },
        onError: fail,
      })
      function fail(error: unknown): void {
        detach?.()
        reject(error)
      }
      if (input === undefined) return
      try {
        detach = onExternalAbort(input, () => {
          detach?.()
          timer.cancel()
          reject(input.reason)
        })
      } catch (error) {
        timer.cancel()
        reject(error)
      }
    })
  }
}
