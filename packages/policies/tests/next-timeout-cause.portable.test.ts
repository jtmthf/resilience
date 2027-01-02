import { expect, it } from '@fixture/test-runner'
import { custom, policy, retry, timeout, TimeoutError } from '@resiliencejs/policies/next'
import { inOrders } from './in-orders.js'
import { payment } from './payment.js'
import { caught, withVirtualTime, type VirtualTime } from './virtual-time.js'

const endless = retry({ retries: Infinity, delay: '2s' })

/** Fails at once with a numbered error. */
function failing(): () => never {
  let calls = 0
  return () => {
    calls += 1
    throw new Error(`down ${calls}`)
  }
}

async function timedOut(time: VirtualTime, result: Promise<unknown>): Promise<TimeoutError> {
  const error = caught(result)
  await time.advance(20_000)
  const reason = await error
  if (!TimeoutError.is(reason)) throw new Error('Expected a timeout')
  return reason
}

it.each(inOrders)(
  'replaces RepetitionTimeoutError: a timeout that ends a delay has the last failure as its cause, %s',
  (_, listOf) =>
    withVirtualTime(async (time) => {
      const error = await timedOut(time, listOf(timeout('5s'), endless).run(failing()))
      expect(error.cause).toMatchObject({ message: 'down 3' })
    }),
)

it('has the failure before the try that it ended as its cause', () =>
  withVirtualTime(async (time) => {
    const tries = [{ takes: 0, fails: true }, { takes: 9_000 }]
    const signals: AbortSignal[] = []
    const { work } = payment(time, tries)
    const result = policy(timeout('5s'), endless).run((context) => {
      signals.push(context.signal)
      return work(context)
    })
    const error = await timedOut(time, result)
    expect(error.cause).toMatchObject({ message: 'declined 1' })
    expect(signals[1]?.reason).toBe(error)
  }))

it.each(inOrders)('has no cause if no try had finished or nothing was retried, %s', (_, listOf) =>
  withVirtualTime(async (time) => {
    const lists = [
      listOf(timeout('5s'), endless),
      listOf(timeout('5s')),
      listOf(retry({ retries: 0 }), timeout('5s')),
    ]
    for (const list of lists) {
      const error = await timedOut(time, list.run(payment(time, [{ takes: Infinity }]).work))
      expect('cause' in error).toBe(false)
    }
  }),
)

it('counts a try that ran out of its own time, but not how its work failed later', () =>
  withVirtualTime(async (time) => {
    for (const overlap of [true, false]) {
      const { work } = payment(time, [{ takes: 2_000, fails: true }, { takes: 9_000 }])
      const list = policy(
        timeout('5s'),
        retry({ retries: Infinity, delay: '2s', overlap }),
        timeout('1s'),
      )
      const { cause } = await timedOut(time, list.run(work))
      expect(cause).toMatchObject({ message: 'The call timed out after 1000 ms' })
      expect(TimeoutError.is(cause) && 'cause' in cause).toBe(false)
    }
  }))

it('has the failure of the outermost retry that had one as its cause', () =>
  withVirtualTime(async (time) => {
    const list = policy(timeout('9s'), endless, timeout('3s'), endless)
    // The inner timeout ends at 3 and 8, and the outer one during the delay after that.
    const error = await timedOut(time, list.run(failing()))
    expect(error.cause).toMatchObject({
      message: 'The call timed out after 3000 ms',
      cause: { message: 'down 4' },
    })
    const inner = await timedOut(time, policy(timeout('5s'), endless, endless).run(failing()))
    expect(inner.cause).toMatchObject({ message: 'down 3' })
  }))

it('has the latest failure of several copies as its cause', () =>
  withVirtualTime(async (time) => {
    const copying = custom((next) =>
      Promise.race([next(), time.sleep(1_000, undefined).then(() => next())]),
    )
    // The copies run at 0, 2 and 4, and at 1, 3 and 5.
    for (const [limit, last] of [
      ['4500ms', 5],
      ['5500ms', 6],
    ] as const) {
      const error = await timedOut(time, policy(timeout(limit), copying, endless).run(failing()))
      expect(error.cause).toMatchObject({ message: `down ${last}` })
    }
  }))

it('says nothing about a retry that had ended before the timeout', () =>
  withVirtualTime(async (time) => {
    const slow = custom(async (next) => {
      const error = await caught(next())
      await time.sleep(9_000, undefined)
      throw error
    })
    const lingering = custom((next) => {
      void next()
      throw new Error('down')
    })
    for (const list of [
      policy(timeout('5s'), slow, retry({ delay: '1s' })),
      policy(timeout('5s'), slow, retry({ delay: '1s' }), lingering),
    ]) {
      const error = await timedOut(
        time,
        list.run(() => new Promise(() => {})),
      )
      expect('cause' in error).toBe(false)
    }
  }))

it('leaves the reason of a caller alone', () =>
  withVirtualTime(async (time) => {
    const controller = new AbortController()
    const reason = new TimeoutError('mine')
    const error = caught(
      policy(timeout('5s'), endless).run(failing(), { signal: controller.signal }),
    )
    await time.advance(3_000)
    controller.abort(reason)
    expect(await error).toBe(reason)
    expect('cause' in reason).toBe(false)
  }))
