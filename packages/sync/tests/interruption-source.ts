import { createCancellationScope } from '@resiliencejs/cancellation'
import type { WaitOptions } from '../src/index.js'

/** One way to interrupt a wait. */
export function interruption(kind: 'signal' | 'scope'): {
  readonly options: WaitOptions
  readonly interrupt: (reason: unknown) => void
} {
  if (kind === 'signal') {
    const controller = new AbortController()
    return {
      options: { signal: controller.signal },
      interrupt: (reason) => controller.abort(reason),
    }
  }
  const scope = createCancellationScope()
  return { options: { scope }, interrupt: (reason) => scope.cancel(reason) }
}
