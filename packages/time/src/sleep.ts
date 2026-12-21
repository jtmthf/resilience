import type { Duration } from './duration.js'
import type { Sleeper, TimerHandle } from './timers.js'

/**
 * Builds a sleep over one-shot scheduling. A schedule that can fail after it
 * returns reports that failure through `onError`.
 */
export function createSleep(
  schedule: (
    delay: Duration,
    callback: () => void,
    onError: (error: unknown) => void,
  ) => TimerHandle,
): Sleeper['sleep'] {
  return function sleep(delay: Duration, input?: AbortSignal): Promise<void> {
    if (input?.aborted) return Promise.reject(input.reason)
    return new Promise<void>((resolve, reject) => {
      // Other listeners on the input can stop propagation of its abort event.
      const signal = input && AbortSignal.any([input])
      const timer = schedule(
        delay,
        () => {
          signal?.removeEventListener('abort', abort)
          // The input's own listeners run before the composed signal's and may deliver this timer.
          if (input?.aborted) reject(input.reason)
          else resolve()
        },
        fail,
      )
      function fail(error: unknown) {
        signal?.removeEventListener('abort', abort)
        reject(error)
      }
      function abort() {
        timer.cancel()
        reject(signal?.reason)
      }
      try {
        signal?.addEventListener('abort', abort, { once: true })
      } catch (error) {
        timer.cancel()
        fail(error)
      }
    })
  }
}
