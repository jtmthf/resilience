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
import { createCancellationScope, withCancellationScope } from '@resilience/cancellation'
import { systemRandom } from '@resilience/schedule'
import { createScriptedRandom, createSeededRandom } from '@resilience/schedule/testing'
import {
  Deadline,
  Duration,
  MonotonicInstant,
  WallClockInstant,
  createMonotonicTimeline,
} from '@resilience/time'
import { systemClock, systemTimeSource } from '@resilience/time/system'
import { createVirtualClock } from '@resilience/time/testing'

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

function errorName(callback) {
  try {
    callback()
    return 'none'
  } catch (error) {
    return error.name
  }
}

function probeDurations() {
  const nanoseconds = (duration) => String(duration.nanoseconds)
  return {
    exact: [
      Duration.hours(1).add(Duration.minutes(30)),
      Duration.seconds(0.1),
      Duration.milliseconds(1.5),
      Duration.weeks(2n ** 64n),
      Duration.seconds(1).multiply(1.1),
      Duration.seconds(1).divide(0.3, { roundingMode: 'floor' }),
      Duration.seconds(1).saturatingSubtract(Duration.minutes(1)),
    ].map(nanoseconds),
    exchange: {
      iso: Duration.parse('1d 1ns').toString(),
      json: JSON.stringify(Duration.parse('PT1.5H')),
      hours: String(
        Duration.parse('9007199254740993h1ns').toUnit('hour', { roundingMode: 'ceil' }),
      ),
    },
    halfEven: [0.5, 1.5, 2.5, 3.5].map((factor) =>
      nanoseconds(Duration.nanoseconds(1).multiply(factor, { roundingMode: 'halfEven' })),
    ),
    rejected: [
      () => Duration.seconds(-1),
      () => Duration.nanoseconds(0.5),
      () => Duration.nanoseconds(2 ** 53),
      () => Duration.seconds(1).subtract(Duration.minutes(1)),
      () => Duration.seconds(1).divide(3),
      () => Duration.seconds(1).add(1000),
      () => +Duration.seconds(1),
    ].map(errorName),
  }
}

function probeDeadlines() {
  const timeline = createMonotonicTimeline()
  let monotonic = 100n
  let wall = 1_000n
  const clock = {
    wallNow: () => WallClockInstant.fromEpochNanoseconds(wall),
    monotonicNow: () => timeline.instant(monotonic),
  }
  const remaining = (deadline) => String(deadline.remaining().nanoseconds)

  const relative = Deadline.after(Duration.nanoseconds(10), clock)
  const absolute = Deadline.at(WallClockInstant.fromEpochNanoseconds(1_010n), clock)
  const expiredTarget = Deadline.at(WallClockInstant.fromEpochNanoseconds(999n), clock)
  const boundaryTarget = Deadline.at(WallClockInstant.fromEpochNanoseconds(1_000n), clock)

  monotonic = 105n
  wall = 5_000n
  const child = Deadline.after(Duration.nanoseconds(2), clock)
  const nested = absolute.constrain(child)
  const relativeRemaining = remaining(relative)
  const absoluteAfterCorrection = remaining(absolute)
  const nestedRemaining = remaining(nested)
  const unlimitedCombinations =
    nested.constrain(Deadline.never) === nested && Deadline.never.constrain(nested) === nested

  monotonic = 107n
  const otherTimeline = createMonotonicTimeline()
  const foreign = Deadline.after(Duration.nanoseconds(1), {
    monotonicNow: () => otherTimeline.instant(monotonic),
  })

  return {
    relative: relativeRemaining,
    absoluteAfterCorrection,
    nested: nestedRemaining,
    expired: remaining(nested),
    expiredTarget: remaining(expiredTarget),
    boundaryTarget: remaining(boundaryTarget),
    unlimited: Deadline.never.isUnlimited,
    unlimitedRemaining: Deadline.never.remaining() === undefined,
    unlimitedCombinations,
    mixedTimeline: errorName(() => nested.constrain(foreign)),
  }
}

function withoutHostRandomness(callback) {
  const originalRandom = Math.random
  Math.random = () => {
    throw new Error('A deterministic source drew host randomness')
  }
  try {
    return callback()
  } finally {
    Math.random = originalRandom
  }
}

function probeRandomness() {
  const draw = (source, count) => Array.from({ length: count }, () => source.next())
  const system = draw(systemRandom, 100)
  return {
    system: {
      inRange: system.every((sample) => sample >= 0 && sample < 1),
      varies: new Set(system).size > 1,
    },
    ...withoutHostRandomness(() => {
      const left = createSeededRandom(0)
      const right = createSeededRandom(0n)
      const scripted = createScriptedRandom([0, 1 - 2 ** -53])
      return {
        seeded: Object.fromEntries(
          [0n, 1n, 1_234_567n, 2n ** 64n - 1n].map((seed) => [
            String(seed),
            draw(createSeededRandom(seed), 5),
          ]),
        ),
        interleaved: [left.next(), right.next(), left.next()],
        scripted: draw(scripted, 2),
        exhausted: errorName(() => scripted.next()),
        repeated: draw(createScriptedRandom([0.5], { onExhausted: 'repeat' }), 2),
        rejected: [
          () => createSeededRandom(-1),
          () => createSeededRandom(2n ** 64n),
          () => createSeededRandom(0.5),
          () => createSeededRandom('1'),
          () => createScriptedRandom([1]),
        ].map(errorName),
      }
    }),
  }
}

async function probeCancellation() {
  const cancelled = (reason, options) => {
    const scope = createCancellationScope(options)
    scope.cancel(reason)
    return scope
  }
  const disposed = createCancellationScope()
  disposed.dispose()

  const external = new AbortController()
  const following = createCancellationScope({ signal: external.signal })
  external.abort()

  const root = createCancellationScope()
  const right = createCancellationScope({ parent: root })
  const left = createCancellationScope({ parent: root })
  const leaf = createCancellationScope({ parent: left })
  left.cancel('left')
  const isolated = [root.signal.aborted, right.signal.aborted]
  const rightLeaf = createCancellationScope({ parent: right })
  root.signal.addEventListener('abort', () => rightLeaf.cancel('competing'))
  root.cancel('first')

  const owner = createCancellationScope()
  const child = createCancellationScope({ parent: owner })
  const grandchild = createCancellationScope({ parent: child })
  owner[Symbol.dispose]()

  let calls = 0
  const skipped = await withCancellationScope(() => (calls += 1), {
    signal: AbortSignal.abort('pre-cancelled'),
  }).catch((reason) => reason)

  return {
    codes: [cancelled().signal.reason.code, disposed.signal.reason.code],
    parentFirst: createCancellationScope({
      parent: cancelled('parent'),
      signal: AbortSignal.abort('external'),
    }).signal.reason,
    falsyReason: cancelled(false).signal.reason === false,
    nativeDefault: following.signal.reason.name,
    descendants: [left.signal.reason, leaf.signal.reason],
    isolated,
    competing: [right.signal.reason, rightLeaf.signal.reason],
    disposed: [
      child.signal.reason.name,
      grandchild.signal.reason.name,
      errorName(() => createCancellationScope({ parent: grandchild })),
    ],
    result: await withCancellationScope(() => 'done'),
    failure: await withCancellationScope(() => Promise.reject(false)).catch((reason) => reason),
    skipped: [skipped, calls],
    stress: await stressCancellation(),
  }
}

async function stressCancellation() {
  const external = new AbortController()
  let listeners = 0
  for (const [method, change] of [
    ['addEventListener', 1],
    ['removeEventListener', -1],
  ]) {
    const original = external.signal[method]
    external.signal[method] = function (...args) {
      listeners += change
      return Reflect.apply(original, this, args)
    }
  }
  const parent = createCancellationScope()
  const signals = []
  const run = (index) =>
    withCancellationScope(
      async (scope) => {
        signals.push(scope.signal)
        const child = createCancellationScope({ parent: scope })
        signals.push(child.signal)
        await Promise.resolve()
        if (index % 3 === 0) return index
        if (index % 3 === 1) throw index
        scope.cancel(index)
        throw child.signal.reason
      },
      { parent, signal: external.signal },
    )
  const { calls: timers, value } = captureScheduling(() =>
    Promise.allSettled(Array.from({ length: 1_000 }, (_, index) => run(index))),
  )
  const results = await value
  return {
    settled: results.every((result, index) =>
      index % 3 === 0 ? result.value === index : result.reason === index,
    ),
    released: signals.length === 2_000 && signals.every((signal) => signal.aborted),
    parentActive: !parent.signal.aborted && !external.signal.aborted,
    listeners,
    timers,
  }
}

async function withoutHostTime(callback) {
  const originals = ['setTimeout', 'performance'].map((name) => [
    name,
    Object.getOwnPropertyDescriptor(globalThis, name),
  ])
  const originalDateNow = Date.now
  const forbidden = () => {
    throw new Error('Virtual time used the host clock or timers')
  }
  const replace = (name, value) =>
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value })
  replace('setTimeout', forbidden)
  replace('performance', { now: forbidden })
  Date.now = forbidden
  // The virtual clock yields only microtasks, so no host task runs before this is undone.
  try {
    return await callback()
  } finally {
    Date.now = originalDateNow
    for (const [name, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else delete globalThis[name]
    }
  }
}

async function probeVirtualTime() {
  const nanoseconds = (quantity) => Duration.nanoseconds(quantity)
  const clock = createVirtualClock({ executionLimit: 10 })
  const events = []
  const record = (label) => events.push(`${label}@${clock.monotonicNow().nanoseconds}`)

  clock.schedule(nanoseconds(5), () => {
    record('A')
    clock.schedule(nanoseconds(0), () => record('C'))
    clock.schedule(nanoseconds(3), () => record('later'))
  })
  clock.schedule(nanoseconds(5), () => record('B'))
  clock.schedule(nanoseconds(5), () => record('cancelled')).cancel()
  clock.advanceBy(nanoseconds(10))

  const controller = new AbortController()
  const work = (async () => {
    await clock.sleep(nanoseconds(2))
    record('slept')
    await clock.sleep(nanoseconds(2))
    record('slept again')
    await clock.sleep(nanoseconds(100), controller.signal)
  })()
  await clock.advanceByAsync(nanoseconds(10))
  const pending = [clock.pendingTimerCount]
  controller.abort(false)
  pending.push(clock.pendingTimerCount)
  const abortReason = await work.catch((reason) => reason)

  clock.setWallClock(WallClockInstant.fromEpochNanoseconds(-7n))
  const repeat = () => clock.schedule(nanoseconds(1), repeat)
  repeat()
  let runaway
  try {
    clock.runAll()
  } catch (error) {
    runaway = [error.name, String(error.instant.nanoseconds), error.executed, error.pending]
  }
  return { events, pending, abortReason, runaway, wall: String(clock.wallNow().epochNanoseconds) }
}

const TEMPORAL_DURATION_LIMIT_NANOSECONDS = 2n ** 53n * 1_000_000_000n
const TEMPORAL_INSTANT_LIMIT_NANOSECONDS = 8_640_000_000_000_000_000_000n

function probeTimeTemporal() {
  const arithmetic = String(Duration.hours(1).add(Duration.minutes(30)).nanoseconds)
  if (typeof Temporal === 'undefined') {
    return {
      available: false,
      arithmetic,
      conversionUnavailable: errorName(() => Duration.seconds(1).toTemporal()),
      fromTemporalUnavailable: errorName(() => Duration.fromTemporal({})),
      instantConversionUnavailable: errorName(() =>
        WallClockInstant.fromEpochNanoseconds(0n).toTemporal(),
      ),
    }
  }

  const temporalDuration = Temporal.Duration.from({ hours: 1, minutes: 30 })
  const duration = Duration.fromTemporal(temporalDuration)
  const durationRoundTrip = duration.toTemporal()
  const maxDuration = Duration.nanoseconds(TEMPORAL_DURATION_LIMIT_NANOSECONDS - 1n)
  const maxDurationRoundTrip = Duration.fromTemporal(maxDuration.toTemporal()).equals(maxDuration)
  const calendarDurations = [
    Temporal.Duration.from({ years: 1 }),
    Temporal.Duration.from({ months: 1 }),
    Temporal.Duration.from({ weeks: 1 }),
    Temporal.Duration.from({ days: 1 }),
  ]
  const temporalInstant = Temporal.Instant.fromEpochNanoseconds(-123_456_789n)
  const instant = WallClockInstant.fromTemporal(temporalInstant)
  const instantRoundTrip = instant.toTemporal()
  const monotonic = createMonotonicTimeline().instant(0n)

  return {
    available: true,
    arithmetic,
    durationNativeType: durationRoundTrip instanceof Temporal.Duration,
    durationRoundTrip: Duration.fromTemporal(durationRoundTrip).equals(duration),
    microsecondsNanoseconds: String(
      Duration.fromTemporal(Temporal.Duration.from({ microseconds: 1 })).nanoseconds,
    ),
    maxDurationRoundTrip,
    negativeRejected: errorName(() =>
      Duration.fromTemporal(Temporal.Duration.from({ seconds: -1 })),
    ),
    calendarRejected: calendarDurations.map((value) =>
      errorName(() => Duration.fromTemporal(value)),
    ),
    outOfRangeRejected: errorName(() =>
      Duration.nanoseconds(TEMPORAL_DURATION_LIMIT_NANOSECONDS).toTemporal(),
    ),
    nonNativeRejected: [
      errorName(() => Duration.fromTemporal({})),
      errorName(() => WallClockInstant.fromTemporal({})),
    ],
    instantNativeType: instantRoundTrip instanceof Temporal.Instant,
    instantRoundTrip: instantRoundTrip.equals(temporalInstant),
    instantEpochNanoseconds: String(instant.epochNanoseconds),
    instantOutOfRangeRejected: [
      errorName(() =>
        WallClockInstant.fromEpochNanoseconds(TEMPORAL_INSTANT_LIMIT_NANOSECONDS + 1n).toTemporal(),
      ),
      errorName(() =>
        WallClockInstant.fromEpochNanoseconds(
          -TEMPORAL_INSTANT_LIMIT_NANOSECONDS - 1n,
        ).toTemporal(),
      ),
    ],
    monotonicExcluded:
      MonotonicInstant.fromTemporal === undefined && monotonic.toTemporal === undefined,
  }
}

export async function runPortableScenario() {
  const zero = Duration.nanoseconds(0)
  let delivered = false
  systemTimeSource.schedule(zero, () => {
    delivered = true
  })
  await systemTimeSource.sleep(zero)
  if (!delivered) throw new Error('Zero sleep skipped the pending timer turn')

  const cancellation = new AbortController()
  cancellation.signal.addEventListener('abort', (event) => event.stopImmediatePropagation())
  const waiting = systemTimeSource.sleep(zero, cancellation.signal)
  cancellation.abort(false)
  await waiting.then(
    () => {
      throw new Error('Sleep ignored cancellation')
    },
    (reason) => {
      if (reason !== false) throw new Error('Sleep lost the abort reason')
    },
  )

  const clockBefore = systemTimeSource.monotonicNow()
  const wallBefore = systemClock.wallNow()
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
  const clockAfter = systemClock.monotonicNow()
  const wallAfter = systemClock.wallNow()
  const elapsed = clockAfter.since(clockBefore)
  const wallMilliseconds = wallAfter.epochNanoseconds / 1_000_000n
  const wallDifference = wallMilliseconds - BigInt(Date.now())
  let independentTimelineRejected = false
  try {
    MonotonicInstant.compare(clockBefore, createMonotonicTimeline().instant(0n))
  } catch (error) {
    independentTimelineRejected = error instanceof RangeError
  }

  const disposalEvents = []
  const resource = createResource(disposalEvents, 'hook')
  resource[Symbol.dispose]()
  resource.dispose()

  return {
    joinTokens: portableInputs.map((tokens) => joinTokens(tokens)),
    summarizeTokens: portableInputs.map((tokens) => summarizeTokens(tokens)),
    durations: probeDurations(),
    deadlines: await withoutHostTime(probeDeadlines),
    randomness: probeRandomness(),
    signals: probeSignalComposition(),
    cancellation: await withoutHostTime(probeCancellation),
    monotonic: {
      advanced: after > before,
      finite: Number.isFinite(before) && Number.isFinite(after),
      nonDecreasing: after >= before,
      nonNegative: before >= 0 && after >= 0,
    },
    systemClock: {
      advanced: elapsed.nanoseconds > 0n,
      elapsedMatches: elapsed.nanoseconds === clockAfter.nanoseconds - clockBefore.nanoseconds,
      nonDecreasing:
        clockAfter.nanoseconds >= clockBefore.nanoseconds && clockBefore.nanoseconds >= 0n,
      wallEpochAligned:
        wallBefore.epochNanoseconds % 1_000_000n === 0n &&
        wallAfter.epochNanoseconds % 1_000_000n === 0n,
      wallMatchesHost: wallDifference >= -5_000n && wallDifference <= 5_000n,
      independentTimelineRejected,
    },
    timers: {
      events: timerEvents,
      preAbortedSleepStartedTimer: preAbortedProbe.calls > 0,
      sleepCancelled: cancelledOutcome === 'cancelled',
      sleepPreAborted: preAbortedOutcome === 'cancelled',
      zeroSleepAsync: !zeroResolvedSynchronously && zeroResolved,
    },
    virtualTime: await withoutHostTime(probeVirtualTime),
    disposalHook: {
      disposed: resource.disposed,
      events: disposalEvents,
    },
    temporal: probeTemporal(),
    timeTemporal: probeTimeTemporal(),
    capabilities: runtimeCapabilities(),
  }
}
