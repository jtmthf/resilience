import { joinTokens } from '@fixture/alpha'
import {
  createResource,
  monotonicNow,
  probeSignalComposition,
  probeTemporal,
  runtimeCapabilities,
  schedule,
  sleep,
} from '@fixture/alpha/compat'
import { summarizeTokens } from '@fixture/beta'

const portableInputs = [
  [' hello ', 'WORLD'],
  [],
  ['', '   '],
  ['  mixed CASE ', 'multi   space', 'tokens'],
]

export async function runPortableScenario() {
  const before = monotonicNow()

  const timerEvents = []
  schedule(0, () => timerEvents.push('zero'))
  const cancel = schedule(0, () => timerEvents.push('cancelled'))
  cancel()
  schedule(10, () => timerEvents.push('ten'))

  let zeroResolved = false
  let zeroResolvedSynchronously = false
  const zeroSleep = sleep(0).then((outcome) => {
    zeroResolved = outcome === 'completed'
  })
  zeroResolvedSynchronously = zeroResolved
  await zeroSleep

  const controller = new AbortController()
  const pendingSleep = sleep(100, controller.signal)
  controller.abort('stop')
  const cancelledOutcome = await pendingSleep

  const preAborted = new AbortController()
  preAborted.abort('already')
  const preAbortedOutcome = await sleep(100, preAborted.signal)

  await sleep(20)
  const after = monotonicNow()

  const disposalHook = []
  const resource = createResource(disposalHook, 'hook')
  resource[Symbol.dispose]()

  return {
    joinTokens: portableInputs.map((tokens) => joinTokens(tokens)),
    summarizeTokens: portableInputs.map((tokens) => summarizeTokens(tokens)),
    signals: probeSignalComposition(),
    monotonic: {
      advanced: after > before,
      finite: Number.isFinite(before) && Number.isFinite(after),
      nonDecreasing: after >= before,
      nonNegative: before >= 0 && after >= 0,
    },
    timers: {
      events: timerEvents,
      sleepCancelled: cancelledOutcome === 'cancelled',
      sleepPreAborted: preAbortedOutcome === 'cancelled',
      zeroSleepAsync: !zeroResolvedSynchronously && zeroResolved,
    },
    disposalHook,
    temporal: probeTemporal(),
    capabilities: runtimeCapabilities(),
  }
}
