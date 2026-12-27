import {
  compose,
  definePolicy,
  Duration,
  timeout,
  type AttemptContext,
  type ExecutionOptions,
  type LifecycleEvent,
} from '@resilience/core'
import { createVirtualClock } from '@resilience/time/testing'
import { expect, it } from '@fixture/test-runner'

const budget = Duration.seconds(1)
const limited = timeout('1s')
const passThrough = definePolicy({ name: 'pass through', wrap: (_context, next) => next() })
const forms = [limited, compose(limited), compose(passThrough, limited)]

function describeEvent(event: LifecycleEvent): readonly unknown[] {
  if (event.type === 'attempt.settled') return [event.type, event.outcome, event.late]
  if (event.type === 'operation.settled') return [event.type, event.outcome]
  return [event.type]
}

it('reports late settlement and quiescence of work that ignores a timeout', async () => {
  for (const form of forms) {
    const time = createVirtualClock()
    const events: LifecycleEvent[] = []
    const released: string[] = []
    const work = async (context: AttemptContext) => {
      context.defer(() => {
        released.push('connection')
      })
      await time.sleep(Duration.seconds(3))
    }
    const options: ExecutionOptions = {
      runtime: { time },
      observers: [
        {
          types: ['operation.settled', 'attempt.settled', 'operation.quiescent'],
          onEvent: (event) => events.push(event),
        },
      ],
    }
    const handle = form.start(work, options)
    await time.advanceByAsync(budget)
    const outcome = await handle.outcome
    expect(outcome.kind).toBe('timeout')
    expect(handle.outstandingWork).toBe(1)
    expect(released).toEqual([])

    await time.advanceByAsync(Duration.seconds(2))
    await handle.quiescence
    expect(handle.outstandingWork).toBe(0)
    expect(released).toEqual(['connection'])
    expect(await handle.outcome).toBe(outcome)
    expect(events.map(describeEvent)).toEqual([
      ['operation.settled', 'timeout'],
      ['attempt.settled', 'success', true],
      ['operation.quiescent'],
    ])
    expect(time.pendingTimerCount).toBe(0)
  }
})

it('starts no work when the timeout is zero', async () => {
  const none = timeout('0s')
  let calls = 0
  for (const form of [none, compose(none), compose(passThrough, none)]) {
    expect((await form.executeOutcome(() => ++calls)).kind).toBe('timeout')
  }
  expect(calls).toBe(0)
})
