import type { AsyncSignal } from '@resiliencejs/sync'
import { RETAINED_LIMIT, type RetentionProbe } from './retention.ts'
import type { FailureTrace } from './trace.ts'

export async function verifyRetained({
  probe,
  trace,
}: {
  readonly probe: RetentionProbe
  readonly trace: FailureTrace
}): Promise<number> {
  const retained = await probe.countRetained()
  trace.record('retained', { retained, limit: RETAINED_LIMIT })
  if (retained > RETAINED_LIMIT) {
    throw new Error(
      `Retained ${retained} tracked objects after quiescence (limit ${RETAINED_LIMIT})`,
    )
  }
  return retained
}

/** Fails a run whose random choices missed the states that defects hide in. */
export function verifyCoverage({
  reached,
  trace,
}: {
  readonly reached: Readonly<Record<string, number>>
  readonly trace: FailureTrace
}): void {
  trace.record('coverage', reached)
  for (const [state, count] of Object.entries(reached)) {
    if (count === 0) throw new Error(`The random transitions never reached ${state}`)
  }
}

export async function verifySignalUsable({
  ready,
  trace,
}: {
  readonly ready: AsyncSignal
  readonly trace: FailureTrace
}): Promise<void> {
  ready.set()
  await ready.wait()
  ready.reset()
  const afterReset = ready.wait()
  const progress = { resumed: false }
  void afterReset.then(() => {
    progress.resumed = true
  })
  await Promise.resolve()
  if (progress.resumed) throw new Error('A wait after reset resolved before the signal was set')
  ready.set()
  trace.record('progress-wait', { resumed: progress.resumed })
  await afterReset
  trace.record('progress', { resumed: true })
}
