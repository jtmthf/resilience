import { describe, expect, it } from '@fixture/test-runner'
import { Duration } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'
import { Gate, type GateOptions } from '../src/index.js'
import { hasEnded } from './has-ended.js'
import { permitOf, rejected } from './permit-of.js'

/** A gate without capacity left, and the permit that has it all. */
function busyGate(options: Partial<GateOptions> = {}) {
  const gate = new Gate({ concurrency: 2, ...options })
  const owner = permitOf(gate.tryAcquire({ weight: gate.snapshot().concurrency }))
  return { gate, owner }
}

describe('an immediate request', () => {
  it('receives a permit for a weight of one, or the reason why not', () => {
    const gate = new Gate({ concurrency: 2 })
    const first = permitOf(gate.tryAcquire())
    permitOf(gate.tryAcquire())
    expect(gate.tryAcquire()).toEqual(rejected('capacity'))
    expect(first.release()).toBe(true)
    expect(first.release()).toBe(false)
    expect(gate.snapshot()).toMatchObject({ active: 1, activeWeight: 1, available: 1 })
    permitOf(gate.tryAcquire())
  })

  it('takes its whole weight or nothing', () => {
    const gate = new Gate({ concurrency: 5 })
    const heavy = permitOf(gate.tryAcquire({ weight: 3 }))
    expect(gate.tryAcquire({ weight: 3 })).toEqual(rejected('capacity'))
    permitOf(gate.tryAcquire({ weight: 2 }))
    expect(gate.snapshot()).toMatchObject({ active: 2, activeWeight: 5, available: 0 })
    heavy.release()
    expect(gate.snapshot()).toMatchObject({ active: 1, activeWeight: 2, available: 3 })
  })

  it('cannot pass a request that waits, even if it would fit', async () => {
    const gate = new Gate({ concurrency: 3 })
    const owner = permitOf(gate.tryAcquire({ weight: 2 }))
    const waiting = gate.acquire({ weight: 2 })
    expect(gate.snapshot()).toMatchObject({ available: 1, waiting: 1 })
    expect(gate.tryAcquire()).toEqual(rejected('capacity'))
    owner.release()
    permitOf(await waiting)
    permitOf(gate.tryAcquire())
  })
})

describe('a request that can wait', () => {
  it('is admitted at once if it fits', async () => {
    const gate = new Gate({ concurrency: 2 })
    permitOf(await gate.acquire({ weight: 2 }))
    expect(gate.snapshot()).toEqual({
      concurrency: 2,
      available: 0,
      active: 1,
      activeWeight: 2,
      waiting: 0,
      waitingWeight: 0,
      closed: false,
    })
  })

  it('waits in arrival order, with lighter requests behind a heavy one', async () => {
    const { gate, owner } = busyGate({ concurrency: 3 })
    const order: string[] = []
    const enter = async (name: string, weight: number) => {
      const permit = permitOf(await gate.acquire({ weight }))
      order.push(name)
      return permit
    }
    const heavy = enter('heavy', 3)
    const light = enter('light', 1)
    const last = enter('last', 2)
    expect(gate.snapshot()).toMatchObject({ waiting: 3, waitingWeight: 6 })
    owner.release()
    const first = await heavy
    expect(await hasEnded(light)).toBe(false)
    first.release()
    await Promise.all([light, last])
    expect(order).toEqual(['heavy', 'light', 'last'])
    expect(gate.snapshot()).toMatchObject({ active: 2, activeWeight: 3, waiting: 0 })
  })

  it('leaves the line as soon as its capacity is reserved', async () => {
    const { gate, owner } = busyGate({ maxWaiting: { count: 1 } })
    const waiting = gate.acquire()
    owner.release()
    expect(gate.snapshot()).toMatchObject({ active: 1, waiting: 0, available: 1 })
    const next = gate.acquire({ weight: 2 })
    expect(gate.snapshot()).toMatchObject({ waiting: 1 })
    permitOf(await waiting).release()
    permitOf(await next)
  })
})

describe('limits on waiting', () => {
  it.each([
    [{ count: 1 }, 1, 'count'],
    [{ weight: 2 }, 2, 'weight'],
    [{ count: 5, weight: 2 }, 2, 'weight'],
    [{ count: 1, weight: 5 }, 1, 'count'],
  ] as const)('of %o refuse a second request as queue-full', async (...row) => {
    const [maxWaiting, weight, limit] = row
    const { gate, owner } = busyGate({ maxWaiting })
    const waiting = gate.acquire({ weight })
    expect(await gate.acquire()).toEqual(rejected('queue-full', limit))
    expect(gate.snapshot()).toMatchObject({ waiting: 1, waitingWeight: weight })
    owner.release()
    permitOf(await waiting)
  })

  it('do not affect a request that fits', async () => {
    const gate = new Gate({ concurrency: 4, maxWaiting: { weight: 1 } })
    permitOf(await gate.acquire({ weight: 4 }))
    expect(await gate.acquire({ weight: 2 })).toEqual(rejected('queue-full', 'weight'))
  })

  it.each([{ count: 0 }, { weight: 0 }, { count: 0, weight: 3 }])(
    'of %o refuse for capacity, because nobody waits',
    async (maxWaiting) => {
      const { gate } = busyGate({ maxWaiting })
      expect(await gate.acquire()).toEqual(rejected('capacity'))
    },
  )

  it('are off by default', async () => {
    const { gate, owner } = busyGate()
    const waits = Array.from({ length: 100 }, () => gate.acquire())
    expect(gate.snapshot()).toMatchObject({ waiting: 100 })
    gate.close()
    expect(await Promise.all(waits)).toEqual(waits.map(() => rejected('closed')))
    owner.release()
  })
})

describe('maxWait', () => {
  it('refuses a request once it has waited too long, and the next one moves up', async () => {
    const clock = createVirtualClock()
    const gate = new Gate({ concurrency: 3, time: clock })
    permitOf(gate.tryAcquire({ weight: 2 }))
    const heavy = gate.acquire({ weight: 3, maxWait: '2s' })
    const light = gate.acquire({ maxWait: '5s' })
    clock.advanceBy(Duration.seconds(2))
    expect(await heavy).toEqual(rejected('wait-expired'))
    permitOf(await light)
    expect(clock.pendingTimerCount).toBe(0)
  })

  it('of zero admits at once or not at all, whatever the limits on waiting', async () => {
    const clock = createVirtualClock()
    const gate = new Gate({ concurrency: 1, maxWaiting: { count: 1 }, time: clock })
    const now = { maxWait: Duration.zero }
    permitOf(await gate.acquire(now))
    void gate.acquire()
    expect(await gate.acquire(now)).toEqual(rejected('wait-expired'))
    expect(gate.snapshot()).toMatchObject({ waiting: 1 })
    expect(clock.pendingTimerCount).toBe(0)
  })

  it('works with the time of the host', async () => {
    const { gate } = busyGate()
    expect(await gate.acquire({ maxWait: '1ms' })).toEqual(rejected('wait-expired'))
  })
})

describe('a closed gate', () => {
  it('refuses waiting and later requests, and leaves owners their permits', async () => {
    const { gate, owner } = busyGate()
    const waiting = gate.acquire()
    gate.close()
    gate.close()
    expect(gate.closed).toBe(true)
    expect(await waiting).toEqual(rejected('closed'))
    expect(await gate.acquire()).toEqual(rejected('closed'))
    expect(gate.tryAcquire()).toEqual(rejected('closed'))
    expect(gate.snapshot()).toMatchObject({ active: 1, activeWeight: 2, waiting: 0, closed: true })
    expect(owner.release()).toBe(true)
    expect(gate.snapshot()).toMatchObject({ active: 0, available: 2 })
  })

  it('takes back capacity that was reserved for a caller who has yet to receive it', async () => {
    const { gate, owner } = busyGate()
    const [selected, waiting] = [gate.acquire({ weight: 2 }), gate.acquire()]
    owner.release()
    gate.close()
    expect(gate.snapshot()).toMatchObject({ active: 0, available: 2, waiting: 0 })
    expect(await selected).toEqual(rejected('closed'))
    expect(await waiting).toEqual(rejected('closed'))
  })
})

describe('simultaneous conditions', () => {
  const aborted = { signal: AbortSignal.abort('stopped') }

  it('are checked as arguments, interruption, closure, weight, capacity, waiting', async () => {
    const { gate } = busyGate({ maxWaiting: { count: 1 } })
    void gate.acquire()
    const heavy = { weight: 3 }
    expect(await gate.acquire()).toEqual(rejected('queue-full', 'count'))
    expect(await gate.acquire(heavy)).toEqual(rejected('weight-exceeded'))
    expect(gate.tryAcquire(heavy)).toEqual(rejected('weight-exceeded'))
    gate.close()
    expect(await gate.acquire(heavy)).toEqual(rejected('closed'))
    expect(gate.tryAcquire(heavy)).toEqual(rejected('closed'))
    await expect(gate.acquire({ ...heavy, ...aborted })).rejects.toBe('stopped')
    await expect(gate.acquire({ weight: 0, ...aborted })).rejects.toThrow(RangeError)
  })

  it('interrupt a request that the gate could admit', async () => {
    const gate = new Gate({ concurrency: 1 })
    await expect(gate.acquire(aborted)).rejects.toBe('stopped')
    expect(gate.snapshot()).toMatchObject({ active: 0 })
  })
})

describe('invalid arguments', () => {
  it.each([0, -1, 1.5, Number.NaN, Infinity, 2 ** 60])('refuse a weight of %s', async (weight) => {
    const gate = new Gate({ concurrency: 2 })
    expect(() => gate.tryAcquire({ weight })).toThrow(RangeError)
    await expect(gate.acquire({ weight })).rejects.toThrow(RangeError)
    expect(gate.snapshot()).toMatchObject({ active: 0, waiting: 0 })
  })

  it.each([0, 1.5, Infinity])('refuse a concurrency of %s', (concurrency) => {
    expect(() => new Gate({ concurrency })).toThrow(RangeError)
  })

  it('refuse limits that are invalid or missing', () => {
    const gateWith = (maxWaiting: unknown) => () =>
      new Gate({ concurrency: 1, maxWaiting: maxWaiting as { count: number } })
    expect(gateWith({})).toThrow(TypeError)
    expect(gateWith({ count: -1 })).toThrow(RangeError)
    expect(gateWith({ weight: 0.5 })).toThrow(RangeError)
    expect(() => new Gate({ concurrency: 1, onEvent: 'log' as unknown as () => void })).toThrow(
      TypeError,
    )
  })

  it('refuse a maxWait that is invalid or cannot be timed, even if the gate is free', async () => {
    const clock = createVirtualClock()
    const gate = new Gate({
      concurrency: 1,
      time: { monotonicNow: () => clock.monotonicNow() },
    })
    await expect(gate.acquire({ maxWait: 'soon' })).rejects.toThrow()
    await expect(gate.acquire({ maxWait: '1s' })).rejects.toThrow(
      new TypeError('maxWait requires a time source that can start timers'),
    )
    expect(gate.snapshot()).toMatchObject({ active: 0 })
  })
})
