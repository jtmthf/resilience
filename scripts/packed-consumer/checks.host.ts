import {
  createResource,
  monotonicNow,
  probeSignalComposition,
  probeTemporal,
  runtimeCapabilities,
  schedule,
  sleep,
  type RuntimeCapabilities,
  type SignalCompositionProbe,
  type SleepOutcome,
  type TemporalProbe,
} from '@fixture/alpha/compat'

const resource: Disposable = createResource([], 'resource')
const outcome: Promise<SleepOutcome> = sleep(0)
const cancel: () => void = schedule(0, () => {})
const now: number = monotonicNow()
const signals: SignalCompositionProbe = probeSignalComposition()
const temporal: TemporalProbe = probeTemporal()
const capabilities: RuntimeCapabilities = runtimeCapabilities()
const controller = new AbortController()
const cancelled: Promise<SleepOutcome> = sleep(1, controller.signal)

// @ts-expect-error delay must be a number
schedule('soon', () => {})
// @ts-expect-error signal must be an AbortSignal
sleep(0, 'signal')
// @ts-expect-error resource names are strings
createResource([], 1)
// @ts-expect-error internal modules are not declared in package exports
type AlphaCompatInternal = typeof import('@fixture/alpha/compat/internal')
// @ts-expect-error source files are not declared in package exports
type AlphaCompatSource = typeof import('@fixture/alpha/src/compat.ts')

export function consumeWithUsing(): string[] {
  const events: string[] = []
  using scoped = createResource(events, 'using')
  events.push(scoped ? 'ready' : 'missing')
  return events
}

export type HostConsumerChecks = [
  typeof resource,
  typeof outcome,
  typeof cancel,
  typeof now,
  typeof signals,
  typeof temporal,
  typeof capabilities,
  typeof cancelled,
  AlphaCompatInternal,
  AlphaCompatSource,
  ReturnType<typeof consumeWithUsing>,
]
