import { createCancellationScope, DeadlineExceededError } from '@resilience/cancellation'
import { exponential, fixed, fullJitter, proportionalJitter } from '@resilience/schedule'
import { createScriptedRandom, createSeededRandom } from '@resilience/schedule/testing'
import { Deadline, Duration } from '@resilience/time'
import { createVirtualClock, ExecutionLimitError } from '@resilience/time/testing'

const ns = Duration.nanoseconds
const schedule = exponential(ns(1000)).jittered(fullJitter()).limit(2)

// Each entry pairs a monotonic timestamp with a delay (both in ns) or a terminal outcome.
async function traverse(time, seed, budget, cancelAt) {
  const deadline = Deadline.at(time.wallNow().add(ns(budget)), time)
  using parent = createCancellationScope({ time, deadline })
  using child = createCancellationScope({ parent })
  const reason = { source: 'parent' }
  if (cancelAt !== undefined) time.schedule(ns(cancelAt), () => parent.cancel(reason))

  const driver = schedule.driver({ time, random: createSeededRandom(seed) })
  const trace = []
  const now = () => Number(time.monotonicNow().nanoseconds)
  for (;;) {
    if (child.signal.aborted || child.deadline.remaining().nanoseconds === 0n) {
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
      if (error !== reason && !(error instanceof DeadlineExceededError)) throw error
      trace.push([now(), error === reason ? 'parent' : error.code])
      return trace
    }
  }
}

async function runConcurrent(time) {
  const [success, cancelled, expired, independent] = await Promise.all([
    traverse(time, 0, 3000),
    traverse(time, 0, 3000, 500),
    traverse(time, 0, 1200),
    traverse(time, 1, 3000),
  ])
  return { success, cancelled, expired, independent }
}

async function runBatch(count) {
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
  ]) {
    await time.advanceToAsync(start.add(ns(at)))
    if (time.pendingTimerCount !== 2 * active * count) {
      throw new Error(`Unexpected timer count at ${at}ns: ${time.pendingTimerCount}`)
    }
  }
  return results
}

async function runExecution() {
  const [first] = await runBatch(1)
  const expected = JSON.stringify(first)
  for (const replay of await runBatch(64)) {
    if (expected !== JSON.stringify(replay)) throw new Error('Execution replay diverged')
  }
  return first
}

function runOrderChecks() {
  const time = createVirtualClock()
  const driver = (definition) => definition.driver({ time, random: createScriptedRandom([0.75]) })
  const next = (current, input) => {
    const decision = current.next(input)
    return decision.type === 'stop' ? 'stop' : Number(decision.delay.nanoseconds)
  }
  const base = fixed(ns(200))
  const cap = ns(100)
  const jitter = proportionalJitter(0.2)
  const backoff = exponential(ns(10))
  const reset = ({ input }) => input === 'reset'
  const resetTrace = (definition) => {
    const current = driver(definition)
    return [next(current, 'start'), next(current, 'reset')]
  }
  return {
    capFirst: next(driver(base.cap(cap).jittered(jitter))),
    capLast: next(driver(base.jittered(jitter).cap(cap))),
    resetFirst: resetTrace(backoff.resetWhen(reset).limit(1)),
    resetLast: resetTrace(backoff.limit(1).resetWhen(reset)),
  }
}

function runRunaway() {
  const time = createVirtualClock({ executionLimit: 5 })
  let pending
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
    pending.cancel()
    return {
      instant: Number(error.instant.nanoseconds),
      executed: error.executed,
      pending: error.pending,
      remaining: time.pendingTimerCount,
    }
  }
  throw new Error('Expected the virtual execution limit to stop the loop')
}

export async function runDeterministicChecks() {
  return {
    execution: await runExecution(),
    order: runOrderChecks(),
    runaway: runRunaway(),
  }
}
