import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createMonotonicTimeline,
  Duration,
  MonotonicInstant,
  WallClockInstant,
  type TimeSource,
} from '../src/index.js'
import { createVirtualClock, ExecutionLimitError, type VirtualClock } from '../src/testing.js'

const seconds = (quantity: number) => Duration.seconds(quantity)

describe('readings', () => {
  it('starts at the Unix epoch and monotonic zero with an empty queue', () => {
    const clock = createVirtualClock()
    expect(clock.wallNow().epochNanoseconds).toBe(0n)
    expect(clock.monotonicNow().nanoseconds).toBe(0n)
    expect(clock.pendingTimerCount).toBe(0)
  })

  it('moves both explicit initial readings together', () => {
    const clock = createVirtualClock({
      wall: WallClockInstant.fromEpochNanoseconds(-1_000_000_000n),
      monotonic: seconds(7),
    })
    const start = clock.monotonicNow()
    clock.advanceBy(seconds(3))
    expect(clock.wallNow().epochNanoseconds).toBe(2_000_000_000n)
    expect(clock.monotonicNow().nanoseconds).toBe(10_000_000_000n)
    clock.advanceTo(start.add(seconds(5)))
    expect(clock.wallNow().epochNanoseconds).toBe(4_000_000_000n)
    expect(clock.monotonicNow().nanoseconds).toBe(12_000_000_000n)
  })

  it('corrects the wall clock in either direction without moving monotonic time', () => {
    const clock = createVirtualClock({ monotonic: seconds(1) })
    clock.setWallClock(WallClockInstant.fromEpochNanoseconds(100n))
    expect(clock.wallNow().epochNanoseconds).toBe(100n)
    clock.setWallClock(WallClockInstant.fromEpochNanoseconds(-100n))
    expect(clock.wallNow().epochNanoseconds).toBe(-100n)
    expect(clock.monotonicNow().nanoseconds).toBe(1_000_000_000n)
    clock.advanceBy(Duration.nanoseconds(150))
    expect(clock.wallNow().epochNanoseconds).toBe(50n)
  })

  it('rejects earlier targets and targets from another timeline without moving', () => {
    const clock = createVirtualClock({ monotonic: seconds(1) })
    const start = clock.monotonicNow()
    clock.advanceBy(seconds(1))
    expect(() => clock.advanceTo(start)).toThrow(RangeError)
    expect(() => clock.advanceTo(createMonotonicTimeline().instant(9_000_000_000n))).toThrow(
      RangeError,
    )
    expect(() => MonotonicInstant.compare(start, createVirtualClock().monotonicNow())).toThrow(
      RangeError,
    )
    expect(clock.monotonicNow().since(start).equals(seconds(1))).toBe(true)
  })
})

/** Records each label with the virtual second at which its callback ran. */
function recorder(clock: VirtualClock) {
  const events: [string, number][] = []
  const at = () => Number(clock.monotonicNow().nanoseconds) / 1e9
  return { events, record: (label: string) => events.push([label, at()]) }
}

describe('synchronous advancement', () => {
  it('runs newly scheduled work due within the advance at its own instant', () => {
    const clock = createVirtualClock()
    const { events, record } = recorder(clock)
    clock.schedule(seconds(5), () => {
      record('first')
      clock.schedule(seconds(3), () => record('second'))
      clock.schedule(seconds(6), () => record('outside'))
    })
    clock.advanceBy(seconds(10))
    expect(events).toEqual([
      ['first', 5],
      ['second', 8],
    ])
    expect(clock.monotonicNow().nanoseconds).toBe(10_000_000_000n)
    expect(clock.wallNow().epochNanoseconds).toBe(10_000_000_000n)
    expect(clock.pendingTimerCount).toBe(1)
  })

  it('orders by instant, then registration, including nested zero delays', () => {
    const clock = createVirtualClock()
    const { events, record } = recorder(clock)
    clock.schedule(seconds(2), () => record('late'))
    clock.schedule(seconds(1), () => {
      record('A')
      clock.schedule(Duration.zero, () => record('C'))
    })
    clock.schedule(seconds(1), () => record('B'))
    clock.advanceBy(seconds(2))
    expect(events).toEqual([
      ['A', 1],
      ['B', 1],
      ['C', 1],
      ['late', 2],
    ])
  })

  it('advances to the next instant, running everything due there', () => {
    const clock = createVirtualClock()
    const { events, record } = recorder(clock)
    clock.schedule(seconds(3), () => record('later'))
    clock.schedule(seconds(1), () => record('A'))
    clock.schedule(seconds(1), () => record('B'))
    clock.advanceToNextTimer()
    expect(events).toEqual([
      ['A', 1],
      ['B', 1],
    ])
    clock.advanceToNextTimer()
    clock.advanceToNextTimer()
    expect(events.at(-1)).toEqual(['later', 3])
    expect(clock.monotonicNow().nanoseconds).toBe(3_000_000_000n)
  })

  it('runs all work and stops at the last timer', () => {
    const clock = createVirtualClock()
    const { events, record } = recorder(clock)
    clock.schedule(seconds(1), () => {
      clock.schedule(seconds(4), () => record('nested'))
    })
    clock.runAll()
    expect(events).toEqual([['nested', 5]])
    expect(clock.pendingTimerCount).toBe(0)
    expect(clock.monotonicNow().nanoseconds).toBe(5_000_000_000n)
  })

  it('runs zero-delay work only when advanced, even by zero', () => {
    const clock = createVirtualClock()
    const { events, record } = recorder(clock)
    clock.schedule(Duration.zero, () => record('zero'))
    expect(events).toEqual([])
    clock.advanceBy(Duration.zero)
    expect(events).toEqual([['zero', 0]])
  })

  it('keeps timers on the monotonic timeline across a wall-clock correction', () => {
    const clock = createVirtualClock()
    const { events, record } = recorder(clock)
    clock.schedule(seconds(1), () => {
      clock.setWallClock(WallClockInstant.fromEpochNanoseconds(-5_000_000_000n))
    })
    clock.schedule(seconds(2), () => record('timer'))
    clock.advanceBy(seconds(3))
    expect(events).toEqual([['timer', 2]])
    expect(clock.wallNow().epochNanoseconds).toBe(-3_000_000_000n)
  })

  it('cancels pending work idempotently, including peers due at the same instant', () => {
    const clock = createVirtualClock()
    const { events, record } = recorder(clock)
    const own = clock.schedule(seconds(1), () => {
      record('A')
      own.cancel()
      peer.cancel()
    })
    const peer = clock.schedule(seconds(1), () => record('B'))
    const other = clock.schedule(seconds(1), () => record('C'))
    const cancelled = clock.schedule(seconds(1), () => record('D'))
    cancelled.cancel()
    cancelled.cancel()
    expect(clock.pendingTimerCount).toBe(3)
    clock.runAll()
    own.cancel()
    other.cancel()
    expect(events).toEqual([
      ['A', 1],
      ['C', 1],
    ])
    expect(clock.pendingTimerCount).toBe(0)
  })

  it('rejects invalid timers without queueing them', () => {
    const clock = createVirtualClock()
    expect(() => clock.schedule(1 as never, () => {})).toThrow(TypeError)
    expect(() => clock.schedule(seconds(1), undefined as never)).toThrow(TypeError)
    expect(clock.pendingTimerCount).toBe(0)
  })
})

describe('failed advancement', () => {
  it('stops at the failing instant with the original error and remaining queue', () => {
    const clock = createVirtualClock()
    const { events, record } = recorder(clock)
    const failure = { failed: true }
    clock.schedule(seconds(2), () => {
      throw failure
    })
    clock.schedule(seconds(2), () => record('peer'))
    clock.schedule(seconds(3), () => record('later'))
    expect(thrownBy(() => clock.advanceBy(seconds(10)))).toBe(failure)
    expect(clock.monotonicNow().nanoseconds).toBe(2_000_000_000n)
    expect(clock.wallNow().epochNanoseconds).toBe(2_000_000_000n)
    expect(clock.pendingTimerCount).toBe(2)
    expect(events).toEqual([])
    clock.advanceBy(seconds(1))
    expect(events).toEqual([
      ['peer', 2],
      ['later', 3],
    ])
  })

  it('rejects recursive advancement from a callback and stays usable', () => {
    const clock = createVirtualClock()
    const { events, record } = recorder(clock)
    const errors: unknown[] = []
    clock.schedule(seconds(1), () => {
      for (const advance of [
        () => clock.advanceBy(seconds(1)),
        () => clock.advanceTo(clock.monotonicNow()),
        () => clock.advanceToNextTimer(),
        () => clock.runAll(),
      ]) {
        errors.push(thrownBy(advance))
      }
    })
    clock.schedule(seconds(2), () => record('later'))
    clock.advanceBy(seconds(1))
    expect(errors).toHaveLength(4)
    for (const error of errors)
      expect(error).toMatchObject({ message: expect.stringContaining('already advancing') })
    expect(events).toEqual([])
    clock.advanceBy(seconds(1))
    expect(events).toEqual([['later', 2]])
  })

  it('bounds runaway work and reports the instant, executed and pending counts', () => {
    const clock = createVirtualClock({ executionLimit: 3 })
    let runs = 0
    const repeat = () => {
      runs += 1
      clock.schedule(seconds(1), repeat)
    }
    clock.schedule(seconds(1), repeat)
    clock.schedule(seconds(60), () => {})
    const error = thrownBy(() => clock.runAll())
    expect(error).toBeInstanceOf(ExecutionLimitError)
    const { instant, executed, pending } = error as ExecutionLimitError
    expect(instant.equals(clock.monotonicNow())).toBe(true)
    expect(instant.nanoseconds).toBe(3_000_000_000n)
    expect({ runs, executed, pending }).toEqual({ runs: 3, executed: 3, pending: 2 })
    expect(clock.pendingTimerCount).toBe(2)
    // Each advance has its own allowance.
    clock.advanceBy(seconds(3))
    expect(runs).toBe(6)
  })

  it('allows exactly the limit', () => {
    const clock = createVirtualClock({ executionLimit: 1 })
    clock.schedule(seconds(1), () => {})
    clock.runAll()
    expect(clock.pendingTimerCount).toBe(0)
  })

  it('bounds zero-delay loops at 10,000 callbacks by default', () => {
    const looping = createVirtualClock()
    const loop = () => {
      looping.schedule(Duration.zero, loop)
    }
    loop()
    expect(thrownBy(() => looping.advanceBy(Duration.zero))).toMatchObject({
      executed: 10_000,
      pending: 1,
    })
  })

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects an execution limit of %s',
    (executionLimit) => {
      expect(() => createVirtualClock({ executionLimit })).toThrow(RangeError)
    },
  )

  it('rejects an execution limit that is not a number', () => {
    expect(() => createVirtualClock({ executionLimit: '5' as never })).toThrow(TypeError)
  })
})

describe('sleep', () => {
  it('settles during an asynchronous advance, at its own instant', async () => {
    const clock = createVirtualClock()
    const { events, record } = recorder(clock)
    const work = (async () => {
      await clock.sleep(seconds(5))
      record('first')
      await clock.sleep(seconds(3))
      record('second')
    })()
    expect(clock.pendingTimerCount).toBe(1)
    await clock.advanceByAsync(seconds(10))
    await work
    expect(events).toEqual([
      ['first', 5],
      ['second', 8],
    ])
    expect(clock.monotonicNow().nanoseconds).toBe(10_000_000_000n)
  })

  it('completes only after a synchronous advance returns, even for zero', async () => {
    const clock = createVirtualClock()
    const { events, record } = recorder(clock)
    const work = clock.sleep(Duration.zero).then(() => record('woke'))
    await Promise.resolve()
    expect(events).toEqual([])
    clock.advanceBy(seconds(4))
    expect(events).toEqual([])
    await work
    expect(events).toEqual([['woke', 4]])
  })

  it('rejects a pre-aborted sleep with its reason and no timer', async () => {
    const clock = createVirtualClock()
    const signal = AbortSignal.abort(0)
    await expect(clock.sleep(seconds(1), signal)).rejects.toBe(0)
    expect(clock.pendingTimerCount).toBe(0)
  })

  it('cancels its timer on abort and rejects with the original reason', async () => {
    const clock = createVirtualClock()
    const controller = new AbortController()
    const reason = { stopped: true }
    const work = clock.sleep(seconds(1), controller.signal)
    expect(clock.pendingTimerCount).toBe(1)
    controller.abort(reason)
    expect(clock.pendingTimerCount).toBe(0)
    await expect(work).rejects.toBe(reason)
  })

  it('rejects when an earlier abort listener advances past the wake-up', async () => {
    const clock = createVirtualClock()
    const controller = new AbortController()
    controller.signal.addEventListener('abort', () => clock.advanceBy(seconds(1)))
    const work = clock.sleep(seconds(1), controller.signal)
    controller.abort('stop')
    await expect(work).rejects.toBe('stop')
    expect(clock.pendingTimerCount).toBe(0)
  })

  it('stays settled when its signal aborts after completion', async () => {
    const clock = createVirtualClock()
    const controller = new AbortController()
    const work = clock.sleep(seconds(1), controller.signal)
    clock.advanceBy(seconds(1))
    controller.abort()
    await expect(work).resolves.toBeUndefined()
  })

  it('rejects an invalid delay without leaving a timer', async () => {
    const clock = createVirtualClock()
    await expect(clock.sleep(1 as never)).rejects.toThrow(TypeError)
    expect(clock.pendingTimerCount).toBe(0)
  })
})

describe('asynchronous advancement', () => {
  it('runs continuations before the first timer, between equal timers and at the end', async () => {
    const clock = createVirtualClock()
    const { events, record } = recorder(clock)
    void Promise.resolve().then(() => clock.schedule(seconds(1), () => record('registered')))
    void clock.sleep(seconds(2)).then(() => record('continuation'))
    clock.schedule(seconds(2), () => record('peer'))
    clock.schedule(seconds(3), () => {
      void Promise.resolve().then(() => clock.schedule(Duration.zero, () => record('final')))
    })
    await clock.advanceByAsync(seconds(3))
    expect(events).toEqual([
      ['registered', 1],
      ['continuation', 2],
      ['peer', 2],
      ['final', 3],
    ])
  })

  it('advances to a target, to the next timer and through all work', async () => {
    const clock = createVirtualClock()
    const { events, record } = recorder(clock)
    const work = (async () => {
      await Promise.resolve()
      for (const label of ['A', 'B', 'C']) {
        await clock.sleep(seconds(2))
        record(label)
      }
    })()
    await clock.advanceToNextTimerAsync()
    expect(events).toEqual([['A', 2]])
    await clock.advanceToAsync(clock.monotonicNow().add(seconds(3)))
    expect(events.at(-1)).toEqual(['B', 4])
    expect(clock.monotonicNow().nanoseconds).toBe(5_000_000_000n)
    await clock.runAllAsync()
    await work
    expect(events.at(-1)).toEqual(['C', 6])
    expect(clock.monotonicNow().nanoseconds).toBe(6_000_000_000n)
  })

  it('follows continuation chains up to the documented 100 microtask turns', async () => {
    const afterTurns = async (turns: number) => {
      const clock = createVirtualClock()
      let ran = false
      clock.schedule(seconds(1), () => {
        void (async () => {
          for (let turn = 0; turn < turns; turn += 1) await Promise.resolve()
          clock.schedule(Duration.zero, () => {
            ran = true
          })
        })()
      })
      await clock.runAllAsync()
      return ran
    }
    expect(await afterTurns(99)).toBe(true)
    expect(await afterTurns(200)).toBe(false)
  })

  it('rejects concurrent advancement from every control until it settles', async () => {
    const clock = createVirtualClock()
    const { events, record } = recorder(clock)
    clock.schedule(seconds(1), () => record('timer'))
    const running = clock.advanceByAsync(seconds(1))
    expect(() => clock.advanceBy(seconds(1))).toThrow('already advancing')
    expect(() => clock.runAll()).toThrow('already advancing')
    await expect(clock.advanceByAsync(seconds(1))).rejects.toThrow('already advancing')
    await running
    expect(events).toEqual([['timer', 1]])
    await clock.advanceByAsync(seconds(1))
    expect(clock.monotonicNow().nanoseconds).toBe(2_000_000_000n)
  })

  it('preserves the failing instant, original error and queue, then recovers', async () => {
    const clock = createVirtualClock()
    const failure = new Error('callback failed')
    clock.schedule(seconds(1), () => {
      throw failure
    })
    const later = clock.sleep(seconds(2))
    await expect(clock.advanceByAsync(seconds(5))).rejects.toBe(failure)
    expect(clock.monotonicNow().nanoseconds).toBe(1_000_000_000n)
    expect(clock.pendingTimerCount).toBe(1)
    await clock.runAllAsync()
    await later
    expect(clock.monotonicNow().nanoseconds).toBe(2_000_000_000n)
  })

  it('bounds a runaway sleep loop', async () => {
    const clock = createVirtualClock({ executionLimit: 5 })
    const controller = new AbortController()
    const loop = (async () => {
      for (;;) await clock.sleep(Duration.zero, controller.signal)
    })()
    const error: unknown = await clock.runAllAsync().catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(ExecutionLimitError)
    expect(error).toMatchObject({ executed: 5, pending: 1 })
    controller.abort('done')
    await expect(loop).rejects.toBe('done')
    expect(clock.pendingTimerCount).toBe(0)
  })

  it('rejects an invalid target and releases the clock', async () => {
    const clock = createVirtualClock({ monotonic: seconds(1) })
    const foreign = createMonotonicTimeline().instant(2_000_000_000n)
    await expect(clock.advanceToAsync(foreign)).rejects.toThrow(RangeError)
    clock.advanceBy(seconds(1))
    expect(clock.monotonicNow().nanoseconds).toBe(2_000_000_000n)
  })
})

describe('isolation', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('never reads host time or starts host timers', async () => {
    const forbidden = vi.fn(() => {
      throw new Error('Unexpected host time access')
    })
    vi.spyOn(Date, 'now').mockImplementation(forbidden)
    vi.stubGlobal('performance', { now: forbidden })
    for (const name of ['setTimeout', 'setInterval', 'setImmediate', 'queueMicrotask']) {
      vi.stubGlobal(name, forbidden)
    }
    const source: TimeSource = createVirtualClock()
    const clock = source as VirtualClock
    const controller = new AbortController()
    const completed = source.sleep(seconds(1), controller.signal)
    const cancelled = source.sleep(seconds(9), controller.signal)
    await clock.advanceByAsync(seconds(2))
    await completed
    controller.abort('stop')
    await expect(cancelled).rejects.toBe('stop')
    clock.runAll()
    expect(clock.pendingTimerCount).toBe(0)
    expect(forbidden).not.toHaveBeenCalled()
  })
})

function thrownBy(callback: () => void): unknown {
  try {
    callback()
  } catch (error) {
    return error
  }
  throw new Error('Expected the callback to throw')
}
