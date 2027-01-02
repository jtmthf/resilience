import { createCancellationScope } from '@resiliencejs/cancellation'
import type { RandomSource } from '@resiliencejs/schedule'
import type { WaitOptions } from '@resiliencejs/sync'

export interface InterruptionSource {
  readonly kind: 'signal' | 'scope' | 'late deadline'
  readonly waitOptions: WaitOptions
  interrupt(reason: number): void
  applied(): boolean
  dispose(): void
}

export function createSignalSource(): InterruptionSource {
  const controller = new AbortController()
  return {
    kind: 'signal',
    waitOptions: { signal: controller.signal },
    interrupt(reason: number): void {
      controller.abort(reason)
    },
    applied(): boolean {
      return controller.signal.aborted
    },
    dispose(): void {},
  }
}

export function createScopeSource(): InterruptionSource {
  const scope = createCancellationScope()
  return {
    kind: 'scope',
    waitOptions: { scope },
    interrupt(reason: number): void {
      scope.cancel(reason)
    },
    applied(): boolean {
      return scope.cancellation !== undefined
    },
    dispose(): void {
      scope.dispose()
    },
  }
}

/** Either kind of source with equal chance. */
export function createRandomSource(random: RandomSource): InterruptionSource {
  return random.next() < 0.5 ? createSignalSource() : createScopeSource()
}
