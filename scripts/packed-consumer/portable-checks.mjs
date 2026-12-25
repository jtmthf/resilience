import { runDeterministicChecks } from './execution.mjs'
import { runtimeCapabilities, probeSignalComposition, createResource } from '@fixture/alpha/compat'
import { summarizeTokens } from '@fixture/beta'
import { compose, execute, executeOutcome } from '@resilience/execution'
import { Duration } from '@resilience/time'
import { systemTimeSource } from '@resilience/time/system'
import { fixed, systemRandom } from '@resilience/schedule'
import { createSeededRandom } from '@resilience/schedule/testing'
import { runUsingScenario } from './using.mjs'

// Keep this small. Only exercise installed entry points and native host capabilities.
export async function runPortableChecks() {
  const capabilities = runtimeCapabilities()
  const events = []
  const resource = createResource(events, 'hook')
  resource[Symbol.dispose]()
  resource.dispose()
  const duration = Duration.seconds(1)
  if (capabilities.temporal) {
    if (Duration.fromTemporal(duration.toTemporal()).nanoseconds !== duration.nanoseconds) {
      throw new Error('Packed Temporal round trip failed')
    }
  } else {
    let rejected = false
    try {
      duration.toTemporal()
    } catch (error) {
      rejected = /Temporal is not available/.test(error.message)
    }
    if (!rejected) throw new Error('Expected Temporal conversion to be unavailable')
  }
  await systemTimeSource.sleep(Duration.zero)
  const startedAt = await execute(({ attempt }) => attempt.startedAt)
  const elapsed = await compose().execute(({ operation }) => operation.startedAt.since(startedAt))
  if (!(elapsed instanceof Duration))
    throw new Error('Execution must share the installed time peer')
  const reason = Symbol('failure')
  for (const run of [executeOutcome, compose().executeOutcome]) {
    const outcome = await run(() => Promise.reject(reason))
    if (outcome.kind !== 'failure' || outcome.error !== reason) {
      throw new Error('Installed executeOutcome must preserve the rejection reason')
    }
  }
  await runDeterministicChecks()
  const decision = fixed(duration).driver().next('input')
  return {
    capabilities,
    signals: probeSignalComposition(),
    using: runUsingScenario(),
    events,
    tokens: summarizeTokens([' hello ', 'WORLD']),
    random: typeof systemRandom.next(),
    seeded: typeof createSeededRandom(0).next(),
    // Installed packages must share one Duration class.
    sharedDuration: decision.type === 'continue' && decision.delay === duration,
  }
}
