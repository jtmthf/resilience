import { runExecution, runOrderChecks, runRunaway } from './execution.mjs'
import { runtimeCapabilities, probeSignalComposition, createResource } from '@fixture/alpha/compat'
import { summarizeTokens } from '@fixture/beta'
import { Duration } from '@resilience/time'
import { systemTimeSource } from '@resilience/time/system'
import { createSchedule, fixed, systemRandom } from '@resilience/schedule'
import { createSeededRandom } from '@resilience/schedule/testing'
import { runUsingScenario } from './using.mjs'

// Interleave two traversals of one definition, then replay the first seed afresh.
function runScheduleScenario() {
  const schedule = createSchedule(
    ({ random }) => random,
    (random, { recurrences }) =>
      recurrences === 2
        ? { type: 'stop' }
        : { type: 'continue', delay: Duration.milliseconds(Math.floor(random.next() * 1000)) },
  )
  const drivers = [0, 1234567].map((seed) => schedule.driver({ random: createSeededRandom(seed) }))
  const next = (driver) => driver.next().delay?.toString() ?? 'stop'
  const interleaved = [1, 2, 3].map(() => drivers.map(next))
  const fresh = next(schedule.driver({ random: createSeededRandom(0) }))
  return { interleaved, fresh }
}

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
    schedule: runScheduleScenario(),
    execution: await runExecution(),
    order: runOrderChecks(),
    runaway: runRunaway(),
  }
}
