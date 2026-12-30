import { array, assert, constantFrom, property } from 'fast-check'
import { expect, it } from '@fixture/test-runner'
import { createCancellationScope, DeadlineExceededError } from '@resiliencejs/cancellation'
import { Deadline, Duration, type TimeSource } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'
import { AsyncSignal, ClosedError, Condition } from '../src/index.js'
import { lateClock, lateScope } from './late-clock.js'
import { microtasks } from './microtasks.js'
import { expectOverdueCallersWithoutNesting, overdueCallers } from './overdue-callers.js'

it('only wakes current waits and registers before returning', async () => {
  const changed = new Condition()
  changed.notifyOne()
  changed.notifyAll()
  const woke: number[] = []
  const waits = [1, 2, 3].map((id) => changed.wait().then(() => woke.push(id)))
  changed.notifyOne()
  await Promise.resolve()
  expect(woke).toEqual([1])
  changed.notifyAll()
  await Promise.all(waits)
  expect(woke).toEqual([1, 2, 3])
})

it('checks immediately and stops at the oldest eligible wait, skipping local failures', async () => {
  const changed = new Condition()
  const failure = new Error('predicate')
  let phase = 0
  const checks: number[] = []
  const woke: unknown[] = []
  const observe = (id: number) =>
    changed
      .waitUntil(() => {
        checks.push(id)
        if (id === 1 && phase === 1) throw failure
        return phase >= id
      })
      .then(
        () => woke.push(id),
        (error: unknown) => woke.push(error),
      )
  const waits = [0, 3, 1, 2].map(observe)
  waits.push(
    changed.wait().then(() => woke.push('plain')),
    observe(4),
  )
  expect(checks).toEqual([0, 3, 1, 2, 4])
  phase = 1
  changed.notifyOne()
  await Promise.resolve()
  expect(woke).toEqual([0, failure, 'plain'])
  expect(checks.slice(5)).toEqual([3, 1, 2])
  phase = 2
  changed.notifyAll()
  await Promise.resolve()
  expect(woke).toEqual([0, failure, 'plain', 2])
  phase = 4
  changed.notifyAll()
  await Promise.all(waits)
  expect(woke).toEqual([0, failure, 'plain', 2, 3, 4])
})

function outcome(wait: Promise<void>): Promise<unknown> {
  return wait.catch((error: unknown) => error)
}

it('removes interrupted waits and closes pending and future waits on disposal', async () => {
  const time = createVirtualClock()
  const budget = Duration.seconds(1)
  using scope = createCancellationScope({ time, deadline: Deadline.after(budget, time) })
  const controller = new AbortController()
  const { signal } = controller
  const changed = new Condition()
  let checks = 0
  const pending = () => {
    checks++
    return false
  }
  const expired = outcome(changed.waitUntil(pending, { scope }))
  const plain = changed.wait()
  const aborted = outcome(changed.waitUntil(pending, { signal, scope }))
  const closed = outcome(changed.wait())
  controller.abort('left')
  time.advanceBy(budget)
  changed.notifyOne()
  changed[Symbol.dispose]()
  await plain
  expect(await expired).toBeInstanceOf(DeadlineExceededError)
  expect(await aborted).toBe('left')
  expect(await closed).toBeInstanceOf(ClosedError)
  expect(await outcome(changed.waitUntil(pending, { signal }))).toBe('left')
  expect(await outcome(changed.waitUntil(pending))).toBeInstanceOf(ClosedError)
  expect(checks).toBe(2)
})

it('excludes waits registered during notification and skips a predicate interrupted during its check', async () => {
  const changed = new Condition()
  const controller = new AbortController()
  let notifying = false
  let late: Promise<unknown> | undefined
  const first = outcome(
    changed.waitUntil(
      () => {
        if (!notifying) return false
        late = outcome(changed.wait())
        controller.abort('stop')
        return true
      },
      { signal: controller.signal },
    ),
  )
  const second = changed.wait()
  notifying = true
  changed.notifyAll()
  changed.close()
  expect(await first).toBe('stop')
  await second
  expect(await late).toBeInstanceOf(ClosedError)
})

it('examines each predicate at most once through the first eligible waiter', async () => {
  await assert(
    property(
      array(constantFrom('plain', 'ready', 'blocked'), { maxLength: 100 }),
      async (kinds) => {
        const changed = new Condition()
        let notifying = false
        const checked: number[] = []
        const waits = kinds.map((kind, id) => {
          const wait =
            kind === 'plain'
              ? changed.wait()
              : changed.waitUntil(() => {
                  if (notifying) checked.push(id)
                  return notifying && kind === 'ready'
                })
          return wait.then(
            () => id,
            () => -1,
          )
        })
        notifying = true
        changed.notifyOne()
        changed.close()
        const winner = kinds.findIndex((kind) => kind !== 'blocked')
        const examined = winner < 0 ? kinds.length : winner + Number(kinds[winner] === 'ready')
        expect(checked).toEqual(Array.from({ length: examined }, (_, id) => id))
        expect(await Promise.all(waits)).toEqual(kinds.map((_, id) => (id === winner ? id : -1)))
      },
    ),
  )
})

it('does not consult deadlines behind the first plain waiter', async () => {
  const clock = createVirtualClock()
  let reads = 0
  const time = {
    monotonicNow() {
      reads++
      return clock.monotonicNow()
    },
    wallNow: () => clock.wallNow(),
    schedule: () => ({ cancel() {} }),
    sleep: clock.sleep.bind(clock),
  }
  using scope = createCancellationScope({
    time,
    deadline: Deadline.after(Duration.seconds(1), time),
  })
  const changed = new Condition()
  const first = changed.wait()
  const rest = Array.from({ length: 128 }, () => changed.wait({ scope }))
  reads = 0
  changed.notifyOne()
  expect(reads).toBe(0)
  await first
  changed.notifyAll()
  await Promise.all(rest)
  expect(reads).toBeGreaterThan(0)

  const overdue = outcome(changed.wait({ scope }))
  const live = changed.wait()
  clock.advanceBy(Duration.seconds(1))
  changed.notifyOne()
  changed.close()
  expect(await overdue).toBeInstanceOf(DeadlineExceededError)
  await live
})

it.each(['immediate', 'queued', 'false'])(
  'preserves a deadline that expires during a predicate check (%s)',
  async (phase) => {
    const clock = createVirtualClock()
    const time = {
      monotonicNow: clock.monotonicNow.bind(clock),
      wallNow: clock.wallNow.bind(clock),
      schedule: () => ({ cancel() {} }),
      sleep: clock.sleep.bind(clock),
    }
    const budget = Duration.seconds(1)
    using scope = createCancellationScope({ time, deadline: Deadline.after(budget, time) })
    const changed = new Condition()
    let checking = phase === 'immediate'
    const failed = outcome(
      changed.waitUntil(
        () => {
          if (!checking) return false
          clock.advanceBy(budget)
          if (phase === 'false') return false
          throw new Error('too late')
        },
        { scope },
      ),
    )
    const live = changed.wait()
    checking = true
    changed.notifyOne()
    await Promise.resolve()
    expect(await Promise.race([failed, Promise.resolve('pending')])).toBeInstanceOf(
      DeadlineExceededError,
    )
    changed.close()
    await live
    expect(await failed).toBe(scope.cancellation?.reason)
  },
)

it.each(['notifyOne', 'close'] as const)(
  'on %s, ends only the wait whose clock fails and still reaches the others',
  async (action) => {
    const clock = createVirtualClock()
    const failure = new Error('clock failed')
    let failing = false
    const time: TimeSource = {
      wallNow: () => clock.wallNow(),
      monotonicNow() {
        if (failing) throw failure
        return clock.monotonicNow()
      },
      schedule: (delay, callback) => clock.schedule(delay, callback),
      sleep: (delay, signal) => clock.sleep(delay, signal),
    }
    const deadline = Deadline.after(Duration.seconds(1), time)
    const scope = createCancellationScope({ deadline, time })
    const changed = new Condition()
    const failed = changed.wait({ scope }).catch((reason: unknown) => reason)
    const other = changed.wait().then(
      () => 'woken',
      (reason: unknown) => (ClosedError.is(reason) ? 'closed' : reason),
    )
    failing = true
    changed[action]()
    expect(await failed).toBe(failure)
    expect(await other).toBe(action === 'close' ? 'closed' : 'woken')
  },
)

it('interrupts overdue callers without nesting when their listeners close it too', async () => {
  const changed = new Condition()
  await expectOverdueCallersWithoutNesting(
    (options) => changed.wait(options),
    () => changed.close(),
  )
})

it('interrupts overdue callers without nesting when their listeners notify', async () => {
  const changed = new Condition()
  await expectOverdueCallersWithoutNesting(
    (options) => changed.wait(options),
    () => changed.notifyAll(),
  )
})

/** Reads how far a wait has got, without awaiting one that may never settle. */
function progressOf(wait: Promise<void>): () => unknown {
  let state: unknown = 'pending'
  void wait.then(
    () => {
      state = 'ready'
    },
    (reason: unknown) => {
      state = reason
    },
  )
  return () => state
}

it('wakes a wait that the listener of an overdue deadline registered before notifying', async () => {
  const changed = new Condition()
  const { scope, expire } = lateScope()
  const waits = [changed.wait({ scope }), changed.wait()]
  scope.signal.addEventListener('abort', () => {
    waits.push(changed.wait())
    changed.notifyAll()
  })
  expire()
  changed.notifyAll()
  const progress = waits.map(progressOf)
  await microtasks(10)
  const [overdue, ...others] = progress.map((read) => read())
  expect(overdue).toBeInstanceOf(DeadlineExceededError)
  expect(others).toEqual(['ready', 'ready'])
})

it('serves a notification that the listener of an overdue deadline requested, as one more wake', async () => {
  const changed = new Condition()
  const { scope, expire } = lateScope()
  const waits = [changed.wait({ scope }), changed.wait(), changed.wait()]
  scope.signal.addEventListener('abort', () => changed.notifyOne())
  expire()
  changed.notifyOne()
  const progress = waits.map(progressOf)
  await microtasks(10)
  const [overdue, ...others] = progress.map((read) => read())
  expect(overdue).toBeInstanceOf(DeadlineExceededError)
  expect(others).toEqual(['ready', 'ready'])
})

it('serves a notification for a waiter that the scan in progress has passed', async () => {
  const changed = new Condition()
  const { scope, expire } = lateScope()
  let ready = false
  scope.signal.addEventListener('abort', () => {
    ready = true
    changed.notifyAll()
  })
  const passed = outcome(changed.waitUntil(() => ready))
  const overdue = outcome(changed.wait({ scope }))
  const blocked = outcome(changed.waitUntil(() => false))
  expire()
  changed.notifyAll()
  // Closing rejects whatever the notifications left.
  changed.close()
  expect(await passed).toBeUndefined()
  expect(await overdue).toBeInstanceOf(DeadlineExceededError)
  expect(await blocked).toBeInstanceOf(ClosedError)
})

it.each(['notifyAll', 'notifyOne', 'close'] as const)(
  'interrupts overdue callers one after another when their listeners mix operations (%s)',
  (operation) => {
    const changed = new Condition()
    let calls = 0
    const callers = overdueCallers(
      (options) => changed.wait(options),
      () => {
        if (calls++ % 2 === 0) changed.notifyAll()
        else changed.close()
      },
    )
    callers.expire()
    changed[operation]()
    expect(callers.depth()).toBe(1)
  },
)

it.each(['condition', 'signal'])(
  'settles every %s waiter before releasing the first',
  async (kind) => {
    const group = kind === 'condition' ? new Condition() : new AsyncSignal()
    const { time, advanceAfterNextRead } = lateClock()
    const scope = createCancellationScope({
      deadline: Deadline.after(Duration.seconds(1), time),
      time,
    })
    const peer = new AbortController()
    scope.signal.addEventListener('abort', () => peer.abort())
    const first = group.wait({ scope })
    const other = group.wait({ signal: peer.signal })

    // Catch-up sees time remaining. Disposing the first wait observes expiry and aborts the peer.
    advanceAfterNextRead()
    if (group instanceof Condition) group.close()
    else group.set()
    expect(peer.signal.aborted).toBe(true)
    for (const wait of [first, other]) {
      if (kind === 'condition') await expect(wait).rejects.toBeInstanceOf(ClosedError)
      else await wait
    }
    scope.dispose()
  },
)
