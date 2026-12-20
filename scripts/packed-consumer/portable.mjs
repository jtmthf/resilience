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

function captureScheduling(callback) {
  const originalSetTimeout = globalThis.setTimeout
  let calls = 0
  globalThis.setTimeout = (...args) => {
    calls += 1
    return Reflect.apply(originalSetTimeout, globalThis, args)
  }
  try {
    return { calls, value: callback() }
  } finally {
    globalThis.setTimeout = originalSetTimeout
  }
}

export async function runPortableScenario() {
  const before = monotonicNow()

  const timerEvents = []
  schedule(0, () => timerEvents.push('zero'))
  const cancel = schedule(0, () => timerEvents.push('cancelled'))
  cancel()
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
  const preAbortedProbe = captureScheduling(() => sleep(100, preAborted.signal))
  const preAbortedOutcome = await preAbortedProbe.value

  await sleep(20)
  const after = monotonicNow()

  const disposalEvents = []
  const resource = createResource(disposalEvents, 'hook')
  resource[Symbol.dispose]()
  resource.dispose()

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
      preAbortedSleepStartedTimer: preAbortedProbe.calls > 0,
      sleepCancelled: cancelledOutcome === 'cancelled',
      sleepPreAborted: preAbortedOutcome === 'cancelled',
      zeroSleepAsync: !zeroResolvedSynchronously && zeroResolved,
    },
    disposalHook: {
      disposed: resource.disposed,
      events: disposalEvents,
    },
    temporal: probeTemporal(),
    capabilities: runtimeCapabilities(),
  }
}
