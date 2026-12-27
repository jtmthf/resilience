import { createCancellationScope, DeadlineExceededError } from '@resiliencejs/cancellation'
import {
  createSchedule,
  exponential,
  fixed,
  fullJitter,
  proportionalJitter,
  type Schedule,
  type ScheduleContext,
  type ScheduleDriver,
} from '@resiliencejs/schedule'
import { createScriptedRandom, createSeededRandom } from '@resiliencejs/schedule/testing'
import { Deadline, Duration, type TimerHandle } from '@resiliencejs/time'
import {
  createVirtualClock,
  ExecutionLimitError,
  type VirtualClock,
} from '@resiliencejs/time/testing'
import { expectedReplay, replayKernel, type Outcomes } from './kernel.ts'

const ns = (value: number) => Duration.nanoseconds(value)
const schedule = exponential('1us').jittered(fullJitter()).limit(2)

interface Traversal {
  readonly time: VirtualClock
  readonly seed: number
  readonly budget: number
  readonly cancelAt?: number
}

// Each entry pairs a monotonic timestamp with a delay (both in ns) or a terminal outcome.
async function traverse({ time, seed, budget, cancelAt }: Traversal) {
  const deadline = Deadline.at(time.wallNow().add(ns(budget)), time)
  using parent = createCancellationScope({ time, deadline })
  using child = createCancellationScope({ parent })
  const reason = { source: 'parent' }
  if (cancelAt !== undefined) time.schedule(ns(cancelAt), () => parent.cancel(reason))

  const driver = schedule.driver({ time, random: createSeededRandom(seed) })
  const trace: [at: number, result: number | string][] = []
  const now = () => Number(time.monotonicNow().nanoseconds)
  for (;;) {
    if (child.signal.aborted || child.deadline.remaining()?.nanoseconds === 0n) {
      throw new Error('Attempted work outside the active scope')
    }
    const decision = driver.next('retry')
    if (decision.type === 'stop') {
      trace.push([now(), 'stop'])
      return trace
    }
    trace.push([now(), Number(decision.delay.nanoseconds)])
    try {
      await time.sleep(decision.delay, child.signal)
    } catch (error) {
      if (error !== child.signal.reason || error !== parent.signal.reason) throw error
      if (error === reason) trace.push([now(), 'parent'])
      else if (error instanceof DeadlineExceededError) trace.push([now(), error.code])
      else throw error
      return trace
    }
  }
}

async function runConcurrent(time: VirtualClock) {
  const [success, cancelled, expired, independent] = await Promise.all([
    traverse({ time, seed: 0, budget: 3000 }),
    traverse({ time, seed: 0, budget: 3000, cancelAt: 500 }),
    traverse({ time, seed: 0, budget: 1200 }),
    traverse({ time, seed: 1, budget: 3000 }),
  ])
  return { success, cancelled, expired, independent }
}

async function runBatch(count: number) {
  const time = createVirtualClock()
  const start = time.monotonicNow()
  const results = Promise.all(Array.from({ length: count }, () => runConcurrent(time)))
  time.setWallClock(time.wallNow().add(Duration.hours(1)))

  // Check before abandoned sleeps or deadlines could fire and hide a leak.
  // Each surviving traversal owns one deadline timer and one sleep.
  for (const [at, active] of [
    [500, 3],
    [1200, 2],
    [2100, 0],
  ] as const) {
    await time.advanceToAsync(start.add(ns(at)))
    if (time.pendingTimerCount !== 2 * active * count) {
      throw new Error(`Unexpected timer count at ${at}ns: ${time.pendingTimerCount}`)
    }
  }
  return results
}

function runOrderChecks() {
  const time = createVirtualClock()
  const driver = (definition: Schedule<string>) =>
    definition.driver({ time, random: createScriptedRandom([0.75]) })
  const next = (current: ScheduleDriver<string>, input: string) => {
    const decision = current.next(input)
    return decision.type === 'stop' ? 'stop' : Number(decision.delay.nanoseconds)
  }
  const base = fixed(ns(200))
  const cap = ns(100)
  const jitter = proportionalJitter(0.2)
  const backoff = exponential(ns(10))
  const reset = ({ input }: ScheduleContext<string>) => input === 'reset'
  const resetTrace = (definition: Schedule<string>) => {
    const current = driver(definition)
    return [next(current, 'start'), next(current, 'reset')]
  }
  return {
    capFirst: next(driver(base.cap(cap).jittered(jitter)), 'start'),
    capLast: next(driver(base.jittered(jitter).cap(cap)), 'start'),
    resetFirst: resetTrace(backoff.resetWhen(reset).limit(1)),
    resetLast: resetTrace(backoff.limit(1).resetWhen(reset)),
  }
}

function runRunaway() {
  const time = createVirtualClock({ executionLimit: 5 })
  let pending: TimerHandle | undefined
  let runs = 0
  function repeat() {
    if (++runs > 5) throw new Error('Virtual execution exceeded its limit')
    pending = time.schedule(Duration.zero, repeat)
  }
  time.schedule(ns(7), repeat)
  try {
    time.runAll()
  } catch (error) {
    if (!(error instanceof ExecutionLimitError)) throw error
    pending?.cancel()
    return {
      instant: Number(error.instant.nanoseconds),
      executed: error.executed,
      pending: error.pending,
      remaining: time.pendingTimerCount,
    }
  }
  throw new Error('Expected the virtual execution limit to stop the loop')
}

// Interleave two traversals of one definition, then replay the first seed afresh.
function runScheduleScenario() {
  const time = createVirtualClock()
  const definition = createSchedule(
    ({ random }) => random,
    (random, { recurrences }) =>
      recurrences === 2
        ? { type: 'stop' }
        : { type: 'continue', delay: Duration.milliseconds(Math.floor(random.next() * 1000)) },
  )
  const drivers = [0, 1234567].map((seed) =>
    definition.driver({ time, random: createSeededRandom(seed) }),
  )
  const next = (driver: ScheduleDriver<undefined>) => {
    const decision = driver.next(undefined)
    return decision.type === 'stop' ? 'stop' : decision.delay.toString()
  }
  const interleaved = [1, 2, 3].map(() => drivers.map(next))
  const fresh = next(definition.driver({ time, random: createSeededRandom(0) }))
  return { interleaved, fresh }
}

// Each outcome is a scalar or an ordered array of JSON values. Keep the
// comparison portable so the isolated runner needs no host assertion library.
function checkOutcomes(
  name: string,
  { actual, expected }: { readonly actual: Outcomes; readonly expected: Outcomes },
) {
  for (const key of new Set([...Object.keys(expected), ...Object.keys(actual)])) {
    const want = JSON.stringify(expected[key])
    const got = JSON.stringify(actual[key])
    if (want !== got) throw new Error(`${name}.${key}: expected ${want}, received ${got}`)
  }
}

export async function runDeterministicChecks(): Promise<void> {
  // Seed 0 draws 0.88331… and 0.43152… against 1000 and 2000 ns.
  const expected = {
    success: [
      [0, 883],
      [883, 863],
      [1746, 'stop'],
    ],
    cancelled: [
      [0, 883],
      [500, 'parent'],
    ],
    expired: [
      [0, 883],
      [883, 863],
      [1200, 'ERR_DEADLINE_EXCEEDED'],
    ],
    independent: [
      [0, 566],
      [566, 1491],
      [2057, 'stop'],
    ],
  }
  const [first] = await runBatch(1)
  if (first === undefined) throw new Error('Expected one traversal')
  checkOutcomes('execution', { actual: first, expected })
  for (const [index, replay] of (await runBatch(64)).entries()) {
    checkOutcomes(`replay[${index}]`, { actual: replay, expected })
  }
  checkOutcomes('order', {
    actual: runOrderChecks(),
    expected: { capFirst: 110, capLast: 100, resetFirst: [10, 'stop'], resetLast: [10, 10] },
  })
  checkOutcomes('runaway', {
    actual: runRunaway(),
    expected: { instant: 7, executed: 5, pending: 1, remaining: 0 },
  })
  checkOutcomes('schedule', {
    actual: runScheduleScenario(),
    expected: {
      interleaved: [
        ['PT0.883S', 'PT0.35S'],
        ['PT0.431S', 'PT0.173S'],
        ['stop', 'stop'],
      ],
      fresh: 'PT0.883S',
    },
  })
  for (const count of [1, 64]) {
    for (const [index, replay] of (await replayKernel(count)).entries()) {
      for (const [name, outcomes] of Object.entries(expectedReplay)) {
        checkOutcomes(`kernel[${index}/${count}].${name}`, {
          actual: replay[name as keyof typeof replay],
          expected: outcomes,
        })
      }
    }
  }
}
