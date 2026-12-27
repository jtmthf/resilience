import { expect, it } from '@fixture/test-runner'
import { Deadline, Duration } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'
import { compose, definePolicy, start } from '../src/index.js'
import { createRecordingObserver } from '../src/testing.js'

const budget = Duration.seconds(1)

it('keeps an ignored timeout outstanding until the physical success', async () => {
  const time = createVirtualClock()
  const recorder = createRecordingObserver()
  const handle = start(() => time.sleep(Duration.seconds(2)), {
    runtime: { time },
    deadline: Deadline.after(budget, time),
    observers: [recorder],
  })
  time.advanceBy(budget)
  const outcome = await handle.outcome
  expect(outcome.kind).toBe('timeout')
  expect(handle.operationId).toBe(recorder.events[0]?.operationId)
  expect(handle.outstandingWork).toBe(1)
  time.advanceBy(budget)
  await handle.quiescence
  expect(handle.outstandingWork).toBe(0)
  expect(await handle.outcome).toBe(outcome)
  expect(
    recorder.events.map((event) =>
      event.type === 'attempt.settled' ? [event.type, event.outcome, event.late] : event.type,
    ),
  ).toEqual([
    'operation.started',
    'attempt.started',
    'scope.cancelled',
    'scope.cancelled',
    'operation.settled',
    ['attempt.settled', 'success', true],
    'operation.quiescent',
  ])
})

it('expires only the wait and drains after a cancelled attempt rejects', async () => {
  const time = createVirtualClock()
  const recorder = createRecordingObserver()
  let reject!: () => void
  const work = new Promise<never>((_, fail) => {
    reject = () => fail(new Error('late'))
  })
  const handle = compose().start(() => work, { runtime: { time }, observers: [recorder] })
  const reason = { stop: true }
  handle.cancel(reason)
  const outcome = await handle.outcome
  expect(outcome.kind).toBe('cancelled')
  if (outcome.kind === 'cancelled') expect(outcome.error).toBe(reason)
  let drained = false
  void handle.quiescence.then(() => {
    drained = true
  })
  const wait = handle.waitForQuiescence(budget)
  time.advanceBy(budget)
  expect(await wait).toBe(false)
  expect(drained).toBe(false)
  expect(handle.outstandingWork).toBe(1)
  expect(recorder.events.map((event) => event.type)).toEqual([
    'operation.started',
    'attempt.started',
    'scope.cancelled',
    'scope.cancelled',
    'operation.settled',
  ])
  const next = handle.waitForQuiescence(budget)
  reject()
  expect(await next).toBe(true)
  await handle.quiescence
  expect(time.pendingTimerCount).toBe(0)
  expect(await handle.waitForQuiescence(budget)).toBe(true)
  expect(
    recorder.events.flatMap((event) =>
      event.type === 'attempt.settled' ? [[event.outcome, event.late]] : [],
    ),
  ).toEqual([['failure', true]])
  expect(recorder.events.at(-1)?.type).toBe('operation.quiescent')
})

it('settles an announced attempt once when a start observer prevents its work', async () => {
  const controller = new AbortController()
  const recorder = createRecordingObserver()
  let calls = 0
  const handle = start(() => ++calls, {
    signal: controller.signal,
    observers: [
      recorder,
      {
        onEvent(event) {
          if (event.type === 'attempt.started') controller.abort()
        },
      },
    ],
  })
  expect((await handle.outcome).kind).toBe('cancelled')
  await handle.quiescence
  expect(calls).toBe(0)
  expect(handle.outstandingWork).toBe(0)
  expect(
    recorder.events.map((event) =>
      event.type === 'attempt.settled' ? [event.type, event.outcome, event.late] : event.type,
    ),
  ).toEqual([
    'operation.started',
    'attempt.started',
    'scope.cancelled',
    ['attempt.settled', 'cancelled', false],
    'operation.settled',
    'operation.quiescent',
  ])
})

it('keeps an attempt outstanding until its classified result is recorded', async () => {
  const seen: unknown[] = []
  let inspect = (_subject: string) => {}
  const inspecting = definePolicy({
    name: 'inspecting',
    wrap(_context, next) {
      inspect = (subject) => {
        seen.push([subject, handle.outstandingWork, next.checkRepetition()])
      }
      return next()
    },
  })
  const handle = compose(inspecting).start(() => Promise.resolve('value'), {
    classifiers: [(_outcome, context) => inspect('attempt' in context ? 'attempt' : 'operation')],
    observers: [{ types: ['attempt.settled'], onEvent: ({ type }) => inspect(type) }],
  })
  await handle.quiescence
  const completed = {
    eligible: false,
    reason: 'prior-completion',
    priorOutcome: { kind: 'success', value: 'value' },
  }
  expect(seen).toMatchObject([
    ['attempt', 1, { eligible: false, reason: 'unsafe-overlap' }],
    ['attempt.settled', 0, completed],
    ['operation', 0, completed],
  ])
})
