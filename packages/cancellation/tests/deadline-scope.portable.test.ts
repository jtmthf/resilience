import { describe, expect, it } from '@fixture/test-runner'
import {
  createMonotonicTimeline,
  Deadline,
  Duration,
  type TimeSource,
  WallClockInstant,
} from '@resiliencejs/time'
import { createVirtualClock, type VirtualClock } from '@resiliencejs/time/testing'
import {
  createCancellationScope,
  DeadlineExceededError,
  ScopeDisposedError,
  withCancellationScope,
} from '../src/index.js'
import { whenCancelled } from '../src/internal.js'

const seconds = (quantity: number) => Duration.seconds(quantity)

function trackingTime(clock: VirtualClock) {
  let scheduled = 0
  const time: TimeSource = {
    wallNow: () => clock.wallNow(),
    monotonicNow: () => clock.monotonicNow(),
    schedule(delay, callback) {
      scheduled += 1
      return clock.schedule(delay, callback)
    },
    sleep: (delay, signal) => clock.sleep(delay, signal),
  }
  return { time, scheduled: () => scheduled }
}

function failingTime(clock: VirtualClock) {
  let failing = false
  const time: TimeSource = {
    wallNow: () => clock.wallNow(),
    monotonicNow: () => {
      if (failing) throw new Error('clock failed')
      return clock.monotonicNow()
    },
    schedule: (delay, callback) => clock.schedule(delay, callback),
    sleep: (delay, signal) => clock.sleep(delay, signal),
  }
  return {
    time,
    fail: () => {
      failing = true
    },
    recover: () => {
      failing = false
    },
  }
}

describe('scope deadlines', () => {
  it('completes disposal once and ignores later inputs when the clock throws', () => {
    const clock = createVirtualClock()
    const { time, fail, recover } = failingTime(clock)
    const deadline = Deadline.after(seconds(5), time)
    const external = new AbortController()
    const parent = createCancellationScope()
    const scope = createCancellationScope({
      parent,
      signal: external.signal,
      deadline,
      time,
    })
    const sources: string[] = []
    let signalEvents = 0
    expect(whenCancelled(scope, (source) => sources.push(source))).toBe(true)
    scope.signal.addEventListener('abort', () => {
      signalEvents += 1
    })
    expect(clock.pendingTimerCount).toBe(1)

    fail()
    expect(() => scope.dispose()).not.toThrow()
    expect(sources).toEqual(['disposal'])
    expect(signalEvents).toBe(1)
    expect(scope.signal.aborted).toBe(true)
    expect(scope.signal.reason).toBeInstanceOf(ScopeDisposedError)
    expect(scope.cancellation?.source).toBe('disposal')
    expect(clock.pendingTimerCount).toBe(0)

    scope.dispose()
    recover()
    external.abort('late external')
    parent.cancel('late parent')
    expect(sources).toEqual(['disposal'])
    expect(signalEvents).toBe(1)
    expect(scope.signal.reason).toBeInstanceOf(ScopeDisposedError)
  })

  it('disposes attached descendants and releases their timers when the clock throws', () => {
    const clock = createVirtualClock()
    const { time, fail } = failingTime(clock)
    const parent = createCancellationScope({
      deadline: Deadline.after(seconds(10), time),
      time,
    })
    const child = createCancellationScope({
      parent,
      deadline: Deadline.after(seconds(5), time),
      time,
    })
    const grandchild = createCancellationScope({ parent: child })
    const sources: string[] = []
    whenCancelled(child, (source) => sources.push(`child ${source}`))
    whenCancelled(grandchild, (source) => sources.push(`grandchild ${source}`))
    expect(clock.pendingTimerCount).toBe(2)

    fail()
    expect(() => parent.dispose()).not.toThrow()
    expect(sources).toEqual(['grandchild disposal', 'child disposal'])
    expect(parent.signal.reason).toBeInstanceOf(ScopeDisposedError)
    expect(child.signal.reason).toBeInstanceOf(ScopeDisposedError)
    expect(grandchild.signal.reason).toBeInstanceOf(ScopeDisposedError)
    expect(clock.pendingTimerCount).toBe(0)
    expect(() => createCancellationScope({ parent: grandchild })).toThrow(ScopeDisposedError)
  })

  it('disposes a subtree when an attached deadline clock throws during propagation', () => {
    const clock = createVirtualClock()
    const parentTime = failingTime(clock)
    const childTime = failingTime(clock)
    const parent = createCancellationScope({
      deadline: Deadline.after(seconds(10), parentTime.time),
      time: parentTime.time,
    })
    const child = createCancellationScope({
      parent,
      deadline: Deadline.after(seconds(5), childTime.time),
      time: childTime.time,
    })
    const sources: string[] = []
    whenCancelled(child, (source) => sources.push(source))
    expect(clock.pendingTimerCount).toBe(2)

    childTime.fail()
    expect(() => parent.dispose()).not.toThrow()
    expect(sources).toEqual(['disposal'])
    expect(parent.signal.reason).toBeInstanceOf(ScopeDisposedError)
    expect(child.signal.reason).toBeInstanceOf(ScopeDisposedError)
    expect(clock.pendingTimerCount).toBe(0)
  })

  it('preserves the callback result and failure when disposal meets a failing clock', async () => {
    const successClock = createVirtualClock()
    const successTime = failingTime(successClock)
    const successDeadline = Deadline.after(seconds(5), successTime.time)
    await expect(
      withCancellationScope(
        () => {
          successTime.fail()
          return 'finished'
        },
        { deadline: successDeadline, time: successTime.time },
      ),
    ).resolves.toBe('finished')
    expect(successClock.pendingTimerCount).toBe(0)

    const failureClock = createVirtualClock()
    const failureTime = failingTime(failureClock)
    const failureDeadline = Deadline.after(seconds(5), failureTime.time)
    await expect(
      withCancellationScope(
        () => {
          failureTime.fail()
          throw new Error('work failed')
        },
        { deadline: failureDeadline, time: failureTime.time },
      ),
    ).rejects.toThrow('work failed')
    expect(failureClock.pendingTimerCount).toBe(0)
  })

  it('releases every shared signal deadline before notifying the first scope listener', () => {
    const time = createVirtualClock()
    const controller = new AbortController()
    const { signal } = controller
    signal.addEventListener('abort', (event) => event.stopImmediatePropagation())
    const options = { time, signal, deadline: Deadline.after(seconds(1), time) }
    createCancellationScope(options).dispose()
    const first = createCancellationScope(options)
    const second = createCancellationScope(options)
    const observed: number[] = []
    first.signal.addEventListener('abort', () => observed.push(time.pendingTimerCount))
    expect(time.pendingTimerCount).toBe(2)
    controller.abort(false)
    expect(observed).toEqual([0])
    expect(first.signal.reason).toBe(false)
    expect(second.signal.reason).toBe(false)
  })

  it('starts unlimited without allocating a timer', () => {
    const clock = createVirtualClock()
    const scope = createCancellationScope({ time: clock })
    expect(scope.deadline).toBe(Deadline.never)
    expect(scope.deadline.isUnlimited).toBe(true)
    expect(scope.signal.aborted).toBe(false)
    expect(clock.pendingTimerCount).toBe(0)
    scope.dispose()
  })

  it('cancels at the effective deadline with a stable error code and releases its timer', () => {
    const clock = createVirtualClock()
    const deadline = Deadline.after(seconds(5), clock)
    const scope = createCancellationScope({ deadline, time: clock })
    expect(scope.deadline).toBe(deadline)
    expect(clock.pendingTimerCount).toBe(1)

    clock.advanceBy(seconds(4))
    expect(scope.signal.aborted).toBe(false)
    clock.advanceBy(seconds(1))
    expect(scope.signal.aborted).toBe(true)
    const reason: unknown = scope.signal.reason
    expect(reason).toBeInstanceOf(DeadlineExceededError)
    expect(reason).toMatchObject({ name: 'DeadlineExceededError', code: 'ERR_DEADLINE_EXCEEDED' })
    expect(clock.pendingTimerCount).toBe(0)

    scope.cancel('later')
    expect(scope.signal.reason).toBe(reason)
    scope.dispose()
    expect(scope.signal.reason).toBe(reason)
  })

  it('cancels an already expired scope without scheduling a timer', () => {
    const clock = createVirtualClock()
    const { time, scheduled } = trackingTime(clock)
    const deadline = Deadline.after(Duration.zero, clock)
    const scope = createCancellationScope({ deadline, time })
    expect(scope.signal.aborted).toBe(true)
    expect(scope.signal.reason).toBeInstanceOf(DeadlineExceededError)
    expect(scheduled()).toBe(0)
    expect(clock.pendingTimerCount).toBe(0)
  })

  it('checks pre-aborted inputs before reading the requested deadline clock or validating timelines', () => {
    const clock = createVirtualClock()
    const foreign = Deadline.after(seconds(1), clock)
    let clockReads = 0
    let timerAllocations = 0
    const time = {
      monotonicNow() {
        clockReads += 1
        throw new Error('unexpected clock read')
      },
      schedule() {
        timerAllocations += 1
        throw new Error('unexpected timer allocation')
      },
    }

    const parent = createCancellationScope()
    parent.cancel('parent')
    const inherited = createCancellationScope({
      parent,
      signal: AbortSignal.abort('external'),
      deadline: foreign,
      time,
    })
    expect(inherited.signal.reason).toBe('parent')

    const external = createCancellationScope({
      signal: AbortSignal.abort('external'),
      deadline: foreign,
      time,
    })
    expect(external.signal.reason).toBe('external')

    const liveClock = createVirtualClock()
    const active = createCancellationScope({
      deadline: Deadline.after(seconds(5), liveClock),
      time: liveClock,
    })
    const child = createCancellationScope({
      parent: active,
      signal: AbortSignal.abort('external'),
      deadline: foreign,
      time,
    })
    expect(child.cancellation?.source).toBe('external')
    active.dispose()
    expect({ clockReads, timerAllocations }).toEqual({ clockReads: 0, timerAllocations: 0 })
  })

  it('rejects a deadline from another timeline before acquiring resources', () => {
    const clock = createVirtualClock()
    const other = createVirtualClock()
    const { time, scheduled } = trackingTime(clock)
    const external = new AbortController()
    const deadline = Deadline.after(seconds(5), other)
    const create = () => createCancellationScope({ deadline, time, signal: external.signal })
    expect(create).toThrow(RangeError)
    expect(create).toThrow('same monotonic timeline as the scope time source')
    expect(scheduled()).toBe(0)
    expect(clock.pendingTimerCount).toBe(0)
    expect(external.signal.aborted).toBe(false)
  })

  it('checks a cancelled parent, external signal and expired deadline in that order', () => {
    const clock = createVirtualClock()
    const deadline = Deadline.after(Duration.zero, clock)
    const external = AbortSignal.abort('external')

    const cancelledParent = createCancellationScope()
    cancelledParent.cancel('parent')
    const first = createCancellationScope({
      parent: cancelledParent,
      signal: external,
      deadline,
      time: clock,
    })
    expect(first.signal.reason).toBe('parent')

    const activeParent = createCancellationScope()
    const second = createCancellationScope({
      parent: activeParent,
      signal: external,
      deadline,
      time: clock,
    })
    expect(second.signal.reason).toBe('external')

    const third = createCancellationScope({ signal: external, deadline, time: clock })
    expect(third.signal.reason).toBe('external')

    const fourth = createCancellationScope({ deadline, time: clock })
    expect(fourth.signal.reason).toBeInstanceOf(DeadlineExceededError)
    expect(clock.pendingTimerCount).toBe(0)
  })
})

/** A TimeSource with a manually moved monotonic reading and a timer that never fires on its own. */
function manualTime(): {
  source: TimeSource & { advanceBy(duration: Duration): void; deliver(): void }
  pending: () => number
} {
  let now = createMonotonicTimeline().instant(0n)
  const timers: { at: bigint; callback: () => void }[] = []
  const source = {
    monotonicNow: () => now,
    wallNow: () => WallClockInstant.fromEpochNanoseconds(0n),
    schedule(delay: Duration, callback: () => void) {
      const timer = { at: now.nanoseconds + delay.nanoseconds, callback }
      timers.push(timer)
      return {
        cancel() {
          const index = timers.indexOf(timer)
          if (index >= 0) timers.splice(index, 1)
        },
      }
    },
    sleep: () => Promise.resolve(),
    advanceBy(duration: Duration) {
      now = now.add(duration)
    },
    deliver() {
      const due = timers.filter((timer) => timer.at <= now.nanoseconds)
      for (const timer of due) {
        const index = timers.indexOf(timer)
        if (index >= 0) timers.splice(index, 1)
        timer.callback()
      }
    },
  }
  return { source, pending: () => timers.length }
}

describe('observed expiry and child deadlines', () => {
  it('inherits unread parent expiry before an already-aborted child signal', () => {
    const { source, pending } = manualTime()
    const deadline = Deadline.after(seconds(5), source)
    const root = createCancellationScope({ deadline, time: source })
    const parent = createCancellationScope({ parent: root })
    const siblingSignal = createCancellationScope({ parent }).signal
    const signal = AbortSignal.abort('external')

    source.advanceBy(seconds(5))
    const child = createCancellationScope({ parent, signal })

    expect(pending()).toBe(0)
    expect(siblingSignal.aborted).toBe(true)
    expect(child.cancellation?.source).toBe('deadline')
    expect(child.signal.reason).toBeInstanceOf(DeadlineExceededError)
    expect(child.signal.reason).toBe(siblingSignal.reason)
    expect(child.signal.reason).toBe(parent.cancellation?.reason)
  })

  it('rejects a child when an expiry listener disposes an ancestor during construction', () => {
    const { source } = manualTime()
    const root = createCancellationScope()
    const deadline = Deadline.after(seconds(5), source)
    const parent = createCancellationScope({ parent: root, deadline, time: source })
    parent.signal.addEventListener('abort', () => root.dispose())

    source.advanceBy(seconds(5))
    expect(() => createCancellationScope({ parent, signal: AbortSignal.abort() })).toThrow(
      ScopeDisposedError,
    )
  })

  it('observes expiry from monotonic time before a delayed timer callback is delivered', () => {
    const { source, pending } = manualTime()
    const deadline = Deadline.after(seconds(5), source)
    const scope = createCancellationScope({ deadline, time: source })
    expect(pending()).toBe(1)

    source.advanceBy(seconds(5))
    expect(scope.signal.aborted).toBe(true)
    expect(scope.signal.reason).toBeInstanceOf(DeadlineExceededError)
    expect(pending()).toBe(0)
  })

  it('cancels the timer when expiry is observed and ignores later delivery', () => {
    const { source, pending } = manualTime()
    const scope = createCancellationScope({
      deadline: Deadline.after(seconds(5), source),
      time: source,
    })
    source.advanceBy(seconds(5))
    expect(scope.signal.reason).toBeInstanceOf(DeadlineExceededError)
    expect(pending()).toBe(0)
    source.deliver()
    expect(scope.signal.reason).toBeInstanceOf(DeadlineExceededError)
  })

  it('waits for the rest of the budget when a timer fires early', () => {
    const clock = createVirtualClock()
    const timers = createVirtualClock()
    const time = {
      monotonicNow: () => clock.monotonicNow(),
      schedule: timers.schedule.bind(timers),
    }
    const { signal } = createCancellationScope({ deadline: Deadline.after(seconds(5), time), time })

    clock.advanceBy(seconds(4))
    timers.advanceBy(seconds(5))
    expect(signal.aborted).toBe(false)
    expect(timers.pendingTimerCount).toBe(1)

    clock.advanceBy(seconds(1))
    timers.advanceBy(seconds(1))
    expect(signal.reason).toBeInstanceOf(DeadlineExceededError)
    expect(timers.pendingTimerCount).toBe(0)
  })

  it('cancels every descendant when releasing a timer runs its callback', () => {
    const clock = createVirtualClock()
    const time = {
      monotonicNow: () => clock.monotonicNow(),
      schedule: (_delay: Duration, callback: () => void) => ({ cancel: callback }),
    }
    const root = createCancellationScope({ deadline: Deadline.after(seconds(5), time), time })
    const child = createCancellationScope({ parent: root })
    root.cancel('stop')
    expect(child.cancellation).toEqual({ source: 'explicit', reason: 'stop' })
    expect(child.signal.reason).toBe('stop')
  })

  it('leaves the parent alone when reading a child that is already cancelled', () => {
    const { source } = manualTime()
    const deadline = Deadline.after(seconds(5), source)
    const parent = createCancellationScope({ deadline, time: source })
    const parentSignal = parent.signal
    const child = createCancellationScope({ parent })
    child.cancel('child')

    source.advanceBy(seconds(5))
    expect(child.signal.reason).toBe('child')
    expect(parentSignal.aborted).toBe(false)
    expect(parent.cancellation?.source).toBe('deadline')
    expect(parentSignal.aborted).toBe(true)
  })

  it('reuses a parent timer for an unchanged or looser inherited deadline', () => {
    const clock = createVirtualClock()
    const parentDeadline = Deadline.after(seconds(5), clock)
    const parent = createCancellationScope({ deadline: parentDeadline, time: clock })
    const unchanged = createCancellationScope({ parent, time: clock })
    const looser = createCancellationScope({
      parent,
      deadline: Deadline.after(seconds(10), clock),
      time: clock,
    })
    expect(unchanged.deadline).toBe(parentDeadline)
    expect(looser.deadline).toBe(parentDeadline)
    expect(clock.pendingTimerCount).toBe(1)

    clock.advanceBy(seconds(5))
    expect(unchanged.signal.reason).toBe(parent.signal.reason)
    expect(looser.signal.reason).toBe(parent.signal.reason)
    expect(clock.pendingTimerCount).toBe(0)
  })

  it('allocates a timer only for a stricter child limit and isolates its expiry', () => {
    const clock = createVirtualClock()
    const parentDeadline = Deadline.after(seconds(10), clock)
    const parent = createCancellationScope({ deadline: parentDeadline, time: clock })
    const stricter = Deadline.after(seconds(2), clock)
    const child = createCancellationScope({ parent, deadline: stricter, time: clock })
    const sibling = createCancellationScope({ parent })
    expect(child.deadline).toBe(stricter)
    expect(clock.pendingTimerCount).toBe(2)

    clock.advanceBy(seconds(2))
    expect(child.signal.reason).toBeInstanceOf(DeadlineExceededError)
    expect(parent.signal.aborted).toBe(false)
    expect(sibling.signal.aborted).toBe(false)
    expect(clock.pendingTimerCount).toBe(1)

    clock.advanceBy(seconds(8))
    expect(parent.signal.reason).toBeInstanceOf(DeadlineExceededError)
    expect(sibling.signal.reason).toBe(parent.signal.reason)
    expect(clock.pendingTimerCount).toBe(0)
  })

  it('inherits the parent time source when a child adds a stricter deadline', () => {
    const clock = createVirtualClock()
    const parent = createCancellationScope({
      deadline: Deadline.after(seconds(10), clock),
      time: clock,
    })
    const child = createCancellationScope({
      parent,
      deadline: Deadline.after(seconds(5), clock),
    })
    expect(clock.pendingTimerCount).toBe(2)
    clock.advanceBy(seconds(5))
    expect(child.signal.reason).toBeInstanceOf(DeadlineExceededError)
    expect(parent.signal.aborted).toBe(false)
    child.dispose()
    expect(clock.pendingTimerCount).toBe(1)
  })

  it('rejects a child time source or stricter deadline from another timeline before acquiring resources', () => {
    const clock = createVirtualClock()
    const other = createVirtualClock()
    const parent = createCancellationScope({
      deadline: Deadline.after(seconds(10), clock),
      time: clock,
    })
    expect(() =>
      createCancellationScope({ parent, deadline: Deadline.after(seconds(5), other), time: other }),
    ).toThrow(RangeError)
    expect(() => createCancellationScope({ parent, time: other })).toThrow(RangeError)
    expect(() =>
      createCancellationScope({ parent, deadline: Deadline.after(seconds(5), other) }),
    ).toThrow(RangeError)
    expect(clock.pendingTimerCount).toBe(1)
    expect(other.pendingTimerCount).toBe(0)
  })

  it('cancels an expired stricter child without allocating a child timer', () => {
    const clock = createVirtualClock()
    const parent = createCancellationScope({
      deadline: Deadline.after(seconds(10), clock),
      time: clock,
    })
    const child = createCancellationScope({
      parent,
      deadline: Deadline.after(Duration.zero, clock),
      time: clock,
    })
    expect(child.signal.reason).toBeInstanceOf(DeadlineExceededError)
    expect(parent.signal.aborted).toBe(false)
    expect(clock.pendingTimerCount).toBe(1)
  })

  it('requires a time source when a finite deadline still needs a timer', () => {
    const clock = createVirtualClock()
    const deadline = Deadline.after(seconds(5), clock)
    const create = () => createCancellationScope({ deadline })
    expect(create).toThrow(TypeError)
    expect(create).toThrow('requires a time source')
    expect(clock.pendingTimerCount).toBe(0)

    clock.advanceBy(seconds(5))
    expect(create().cancellation?.source).toBe('deadline')
  })

  it('releases its timer when it cannot follow the external signal', () => {
    const clock = createVirtualClock()
    const invalid = {} as AbortSignal
    expect(() =>
      createCancellationScope({
        deadline: Deadline.after(seconds(5), clock),
        time: clock,
        signal: invalid,
      }),
    ).toThrow(TypeError)
    expect(clock.pendingTimerCount).toBe(0)
  })

  it('cancels child timers and inherited deadline work when the parent disposes', () => {
    const clock = createVirtualClock()
    const parent = createCancellationScope({
      deadline: Deadline.after(seconds(10), clock),
      time: clock,
    })
    const child = createCancellationScope({
      parent,
      deadline: Deadline.after(seconds(5), clock),
      time: clock,
    })
    expect(clock.pendingTimerCount).toBe(2)
    parent.dispose()
    expect(parent.signal.reason).toBeInstanceOf(ScopeDisposedError)
    expect(child.signal.reason).toBeInstanceOf(ScopeDisposedError)
    expect(clock.pendingTimerCount).toBe(0)
  })

  it('expires a cancellation-aware sleep and releases its timer', async () => {
    const clock = createVirtualClock()
    const scope = createCancellationScope({
      deadline: Deadline.after(seconds(3), clock),
      time: clock,
    })
    const sleeping = clock.sleep(seconds(10), scope.signal)
    expect(clock.pendingTimerCount).toBe(2)
    await clock.advanceByAsync(seconds(3))
    const reason: unknown = scope.signal.reason
    expect(reason).toBeInstanceOf(DeadlineExceededError)
    await expect(sleeping).rejects.toBe(reason)
    expect(clock.pendingTimerCount).toBe(0)
  })

  it('cancels a child timer when the parent is cancelled first', () => {
    const clock = createVirtualClock()
    const parent = createCancellationScope({
      deadline: Deadline.after(seconds(10), clock),
      time: clock,
    })
    const child = createCancellationScope({
      parent,
      deadline: Deadline.after(seconds(2), clock),
    })
    parent.cancel('stop')
    expect(child.signal.reason).toBe('stop')
    expect(clock.pendingTimerCount).toBe(0)
    clock.advanceBy(seconds(10))
    expect(child.signal.reason).toBe('stop')
  })

  it('keeps a child expiry when the parent later disposes', () => {
    const clock = createVirtualClock()
    const parent = createCancellationScope({
      deadline: Deadline.after(seconds(10), clock),
      time: clock,
    })
    const child = createCancellationScope({
      parent,
      deadline: Deadline.after(seconds(2), clock),
    })
    clock.advanceBy(seconds(2))
    const reason: unknown = child.signal.reason
    expect(reason).toBeInstanceOf(DeadlineExceededError)
    parent.dispose()
    expect(child.signal.reason).toBe(reason)
    expect(parent.signal.reason).toBeInstanceOf(ScopeDisposedError)
    expect(clock.pendingTimerCount).toBe(0)
  })

  it('lets an earlier external abort win and cancels the pending deadline timer', () => {
    const clock = createVirtualClock()
    const external = new AbortController()
    const scope = createCancellationScope({
      deadline: Deadline.after(seconds(5), clock),
      time: clock,
      signal: external.signal,
    })
    clock.advanceBy(seconds(4))
    external.abort('external')
    expect(scope.signal.reason).toBe('external')
    expect(clock.pendingTimerCount).toBe(0)
    clock.advanceBy(seconds(1))
    expect(scope.signal.reason).toBe('external')
  })

  it('lets the deadline win when delivery precedes a same-instant external abort', () => {
    const clock = createVirtualClock()
    const external = new AbortController()
    const scope = createCancellationScope({
      deadline: Deadline.after(seconds(5), clock),
      time: clock,
      signal: external.signal,
    })
    clock.schedule(seconds(5), () => external.abort('external'))
    clock.advanceBy(seconds(5))
    expect(scope.signal.reason).toBeInstanceOf(DeadlineExceededError)
  })

  it('keeps the monotonic budget through wall-clock corrections', () => {
    const clock = createVirtualClock()
    const deadline = Deadline.at(clock.wallNow().add(seconds(5)), clock)
    const scope = createCancellationScope({ deadline, time: clock })
    clock.setWallClock(clock.wallNow().add(seconds(100)))
    clock.advanceBy(seconds(4))
    expect(scope.signal.aborted).toBe(false)
    clock.advanceBy(seconds(1))
    expect(scope.signal.reason).toBeInstanceOf(DeadlineExceededError)
  })

  it('keeps the first observed cancellation when explicit cancellation races expiry', () => {
    const clock = createVirtualClock()
    const manual = createCancellationScope({
      deadline: Deadline.after(seconds(5), clock),
      time: clock,
    })
    manual.cancel('manual')
    clock.advanceBy(seconds(5))
    expect(manual.signal.reason).toBe('manual')

    const expired = createCancellationScope({
      deadline: Deadline.after(seconds(5), clock),
      time: clock,
    })
    clock.advanceBy(seconds(5))
    const reason: unknown = expired.signal.reason
    expired.cancel('later')
    expect(expired.signal.reason).toBe(reason)
  })
})
