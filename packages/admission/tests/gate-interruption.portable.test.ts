import { describe, expect, it } from '@fixture/test-runner'
import { createCancellationScope, DeadlineExceededError } from '@resiliencejs/cancellation'
import { Deadline, Duration } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'
import { Gate, type AdmissionOptions } from '../src/index.js'
import { lateScope } from './late-clock.js'
import { permitOf, rejected } from './permit-of.js'

const outcomeOf = (wait: Promise<unknown>) => wait.catch((reason: unknown) => reason)

/** A gate without capacity left, and the permit that has it all. */
function busyGate(concurrency = 2) {
  const gate = new Gate({ concurrency })
  return { gate, owner: permitOf(gate.tryAcquire({ weight: concurrency })) }
}

function source(kind: 'signal' | 'scope') {
  const controller = new AbortController()
  const scope = createCancellationScope()
  const options: AdmissionOptions = kind === 'signal' ? { signal: controller.signal } : { scope }
  const interrupt = (reason: string) =>
    kind === 'signal' ? controller.abort(reason) : scope.cancel(reason)
  return { options, interrupt }
}

for (const kind of ['signal', 'scope'] as const) {
  describe(`a request interrupted by a ${kind}`, () => {
    it('leaves the line, and lighter requests behind it move up', async () => {
      const gate = new Gate({ concurrency: 3 })
      permitOf(gate.tryAcquire({ weight: 2 }))
      const { options, interrupt } = source(kind)
      const heavy = outcomeOf(gate.acquire({ ...options, weight: 3 }))
      const light = gate.acquire()
      interrupt('stopped')
      expect(await heavy).toBe('stopped')
      permitOf(await light)
      expect(gate.snapshot()).toMatchObject({ active: 2, activeWeight: 3, waiting: 0 })
    })

    it('gives reserved capacity to the next request', async () => {
      const { gate, owner } = busyGate()
      const { options, interrupt } = source(kind)
      const first = outcomeOf(gate.acquire({ ...options, weight: 2 }))
      const second = gate.acquire({ weight: 2 })
      owner.release()
      interrupt('stopped')
      expect(await first).toBe('stopped')
      permitOf(await second).release()
      expect(gate.snapshot()).toMatchObject({ active: 0, available: 2 })
    })

    it('keeps the permit if the interruption comes after the promise fulfilled', async () => {
      const { gate, owner } = busyGate()
      const { options, interrupt } = source(kind)
      const wait = gate.acquire(options)
      // Runs before the caller resumes.
      void wait.then(() => interrupt('late'))
      owner.release()
      const permit = permitOf(await wait)
      expect(permit.released).toBe(false)
      expect(gate.snapshot()).toMatchObject({ active: 1 })
      expect(permit.release()).toBe(true)
    })
  })
}

describe('a deadline that has passed before its timer fires', () => {
  it('ends a request whose turn comes too late', async () => {
    const { gate, owner } = busyGate()
    const { scope, expire } = lateScope()
    const overdue = outcomeOf(gate.acquire({ scope }))
    const next = gate.acquire({ weight: 2 })
    expire()
    owner.release()
    expect(await overdue).toBeInstanceOf(DeadlineExceededError)
    permitOf(await next)
  })

  it('comes before a closure that follows, and its listener can use the gate', async () => {
    const { gate, owner } = busyGate()
    const { scope, expire } = lateScope()
    const results: unknown[] = []
    scope.signal.addEventListener('abort', () => {
      owner.release()
      results.push(gate.tryAcquire(), gate.snapshot().active)
      gate.close()
    })
    const overdue = outcomeOf(gate.acquire({ scope }))
    const waiting = gate.acquire()
    expire()
    gate.close()
    expect(results).toEqual([rejected('closed'), 0])
    expect(await overdue).toBeInstanceOf(DeadlineExceededError)
    expect(await waiting).toEqual(rejected('closed'))
    expect(gate.snapshot()).toMatchObject({ active: 0, waiting: 0, available: 2 })
  })

  it('rules out a request that could be admitted at once', async () => {
    const gate = new Gate({ concurrency: 1 })
    const { scope, expire } = lateScope()
    expire()
    expect(await outcomeOf(gate.acquire({ scope, maxWait: Duration.zero }))).toBeInstanceOf(
      DeadlineExceededError,
    )
    expect(gate.snapshot()).toMatchObject({ active: 0 })
  })
})

for (const late of [true, false]) {
  describe(`the earliest limit ends a wait, with late timers: ${late}`, () => {
    it.each([
      [1, 2, 'wait-expired'],
      [2, 1, 'interrupted'],
      [2, 2, 'interrupted'],
    ])('a maxWait of %s s and a deadline in %s s', async (...row) => {
      const [maxWait, deadline, expected] = row
      const clock = createVirtualClock()
      const time = {
        monotonicNow: () => clock.monotonicNow(),
        schedule: (...timer: Parameters<typeof clock.schedule>) =>
          late ? { cancel() {} } : clock.schedule(...timer),
      }
      const gate = new Gate({ concurrency: 1, time })
      const owner = permitOf(gate.tryAcquire())
      const scope = createCancellationScope({
        deadline: Deadline.after(Duration.seconds(deadline), time),
        time,
      })
      const wait = outcomeOf(gate.acquire({ scope, maxWait: Duration.seconds(maxWait) }))
      clock.advanceBy(Duration.seconds(3))
      // With late timers, only now does anything notice.
      owner.release()
      if (expected === 'interrupted') expect(await wait).toBeInstanceOf(DeadlineExceededError)
      else expect(await wait).toEqual(rejected('wait-expired'))
      expect(gate.snapshot()).toMatchObject({ active: 0, available: 1, waiting: 0 })
    })
  })
}

describe('a clock that uses the gate while a request starts to wait', () => {
  /** Runs `use` when the scope is followed, which is after the gate has first looked at the request. */
  function rereadingScope(use: () => void) {
    let reads = -1
    const { scope } = lateScope(() => {
      if (reads >= 0 && ++reads === 2) use()
    })
    return { scope, arm: () => void (reads = 0) }
  }

  it('can free the capacity that the request then takes', async () => {
    const { gate, owner } = busyGate()
    const { scope, arm } = rereadingScope(() => owner.release())
    arm()
    const wait = gate.acquire({ scope })
    expect(owner.released).toBe(true)
    permitOf(await wait)
    expect(gate.snapshot()).toMatchObject({ active: 1, waiting: 0 })
  })

  it('can use up the time of the request, which is then not admitted', async () => {
    const clock = createVirtualClock()
    const gate = new Gate({
      concurrency: 1,
      time: {
        monotonicNow: () => clock.monotonicNow(),
        schedule: () => {
          owner.release()
          clock.advanceBy(Duration.seconds(5))
          return { cancel() {} }
        },
      },
    })
    const owner = permitOf(gate.tryAcquire())
    expect(await gate.acquire({ maxWait: '1s' })).toEqual(rejected('wait-expired'))
    expect(gate.snapshot()).toMatchObject({ active: 0, waiting: 0 })
  })

  it('can take the last place in line, so that the request is refused', async () => {
    const gate = new Gate({ concurrency: 1, maxWaiting: { count: 1 } })
    const owner = permitOf(gate.tryAcquire())
    const others: Promise<unknown>[] = []
    const { scope, arm } = rereadingScope(() => void others.push(gate.acquire()))
    arm()
    expect(await gate.acquire({ scope })).toEqual(rejected('queue-full', 'count'))
    expect(gate.snapshot()).toMatchObject({ waiting: 1 })
    owner.release()
    await Promise.all(others)
  })

  it('can close the gate, which then refuses the request', async () => {
    const { gate } = busyGate()
    const { scope, arm } = rereadingScope(() => gate.close())
    arm()
    expect(await gate.acquire({ scope })).toEqual(rejected('closed'))
  })
})

it('rejects a request whose clock fails, and gives its capacity to the next one', async () => {
  const { gate, owner } = busyGate()
  const broken = { now: false }
  const { scope } = lateScope(() => {
    if (broken.now) throw new Error('broken clock')
  })
  const failed = outcomeOf(gate.acquire({ scope, weight: 2 }))
  const next = gate.acquire({ weight: 2 })
  broken.now = true
  owner.release()
  expect(await failed).toMatchObject({ message: 'broken clock' })
  permitOf(await next)
})

it('starts maxWait when the request arrives, not when it joins the line', async () => {
  const clock = createVirtualClock()
  let reads = Infinity
  const time = {
    monotonicNow: () => {
      // The gate reads the time as the request arrives. Checking the scope then takes a second.
      if (reads++ === 1) clock.advanceBy(Duration.seconds(1))
      return clock.monotonicNow()
    },
    schedule: (...timer: Parameters<typeof clock.schedule>) => clock.schedule(...timer),
  }
  const gate = new Gate({ concurrency: 1, time })
  permitOf(gate.tryAcquire())
  const deadline = Deadline.after(Duration.seconds(10), time)
  const scope = createCancellationScope({ deadline, time })
  reads = 0
  const wait = gate.acquire({ scope, maxWait: '3s' })
  clock.advanceBy(Duration.seconds(2))
  expect(gate.snapshot()).toMatchObject({ waiting: 0 })
  expect(await wait).toEqual(rejected('wait-expired'))
})
