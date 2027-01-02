import { array, assert, boolean, constantFrom, nat, oneof, property, record } from 'fast-check'
import { Duration } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'
import { expect, it } from '@fixture/test-runner'
import { Shutdown, type ShutdownFailure, type ShutdownReport } from '../src/index.js'

type Work = 'stop' | 'cancel'
/** How a call ends: when a step settles it, or before it returns. */
type Ending = 'later' | 'returns' | 'throws'

const names = ['a', 'b', 'c', 'd', 'e']
const ending = constantFrom<Ending>('later', 'later', 'returns', 'throws')
const plan = record({
  stages: array(array(record({ stop: ending, cancel: ending }), { maxLength: 2 }), {
    maxLength: 3,
  }).filter((stages) => stages.flat().length <= names.length),
  steps: array(
    oneof(
      {
        weight: 5,
        arbitrary: record({
          type: constantFrom('settle'),
          component: nat(4),
          during: constantFrom<Work>('stop', 'cancel'),
          fails: boolean(),
        }),
      },
      { weight: 2, arbitrary: record({ type: constantFrom('elapse'), caller: nat(2) }) },
      { weight: 2, arbitrary: record({ type: constantFrom('join', 'interrupt'), caller: nat(2) }) },
    ),
    { maxLength: 25 },
  ),
})

interface Call {
  readonly name: string
  readonly during: Work
  settled: boolean
  settle: (fails: boolean) => void
}

it('keeps the promises of models/shutdown/Shutdown.tla', async () => {
  await assert(
    property(plan, async ({ stages, steps }) => {
      const clock = createVirtualClock()
      const calls: Call[] = []
      const errors: ShutdownFailure[] = []
      const stageOf = new Map<string, number>()
      /** Whether budgets have passed, counted from the clock and not from what the shutdown says. */
      let elapsed = 0

      const isBusy = (name: string) => calls.some((call) => call.name === name && !call.settled)
      const isStopped = (name: string) => calls.some((call) => call.name === name) && !isBusy(name)

      const begin = (name: string, during: Work, how: Ending) => () => {
        // InOrder and Once.
        for (const [other, stage] of stageOf)
          if (stage < (stageOf.get(name) ?? 0)) expect(isStopped(other)).toBe(true)
        expect(calls.some((call) => call.name === name && call.during === during)).toBe(false)
        // CancelledAfterGrace, and never before it was asked to stop.
        if (during === 'cancel') {
          expect(elapsed).toBeGreaterThan(0)
          expect(calls.some((call) => call.name === name && call.during === 'stop')).toBe(true)
        }
        const { promise, resolve, reject } = Promise.withResolvers<void>()
        const call: Call = {
          name,
          during,
          settled: false,
          settle: (fails) => {
            call.settled = true
            const error = new Error(`${name} ${during}`)
            if (fails) errors.push({ component: name, during, error })
            if (fails) reject(error)
            else resolve()
          },
        }
        calls.push(call)
        if (how === 'later') return promise
        promise.catch(() => {})
        call.settle(how === 'throws')
        if (how === 'throws') throw new Error(`${name} ${during}`)
        return undefined
      }

      let count = 0
      const shutdown = new Shutdown({
        grace: '1s',
        cancellationWait: '1s',
        time: clock,
        stages: stages.map((components, stage) =>
          Object.fromEntries(
            components.map(({ stop, cancel }) => {
              const name = names[count++] ?? ''
              stageOf.set(name, stage)
              return [
                name,
                { stop: begin(name, 'stop', stop), cancel: begin(name, 'cancel', cancel) },
              ]
            }),
          ),
        ),
      })
      const all = [...stageOf.keys()]

      const sources = [0, 1, 2].map(() => new AbortController())
      const waits: { readonly caller: number; outcome: unknown }[] = []
      const join = (caller: number) => {
        const wait: (typeof waits)[number] = { caller, outcome: undefined }
        waits.push(wait)
        shutdown.run({ signal: sources[caller]?.signal }).then(
          (report) => (wait.outcome = report),
          (reason: unknown) => (wait.outcome = reason),
        )
      }
      /** What the report has to say, fixed when it is due. */
      let expected: ShutdownReport | undefined
      let final: ShutdownReport | undefined
      void shutdown.quiescence.then((report) => (final = report))

      const check = async () => {
        await clock.advanceByAsync(Duration.zero)
        const isComplete = all.every(isStopped)
        const left = {
          stopping: all.filter(isBusy),
          waiting: all.filter((name) => !calls.some((call) => call.name === name)),
          failures: [...errors],
        }
        // Accurate and ReportStands.
        if (isComplete) expected ??= { kind: 'complete', failures: [...errors] }
        else if (elapsed >= 2) expected ??= { kind: 'incomplete', ...left }
        const { state, ...progress } = shutdown.snapshot()
        expect(progress).toEqual(left)
        const ongoing = ['stopping', 'cancelling', 'incomplete'][elapsed]
        expect(state).toBe(isComplete ? 'complete' : ongoing)
        // CancelledAfterGrace.
        if (elapsed > 0 && !isComplete)
          for (const { name, settled } of calls.filter(({ during }) => during === 'stop'))
            if (!settled)
              expect(calls.some((call) => call.name === name && call.during === 'cancel')).toBe(
                true,
              )
        // Served, SameReport and Independence.
        for (const { caller, outcome } of waits) {
          if (sources[caller]?.signal.aborted === true && outcome === 'interrupted') continue
          expect(outcome).toEqual(expected)
        }
        // CompleteIsFinished and Collected.
        expect(final).toEqual(isComplete ? { kind: 'complete', failures: errors } : undefined)
      }

      join(0)
      await check()
      for (const step of steps) {
        if (step.type === 'settle') {
          const call = calls.find(
            ({ name, during, settled }) =>
              name === names[step.component] && during === step.during && !settled,
          )
          call?.settle(step.fails)
        } else if (step.type === 'elapse') {
          if (elapsed < 2) elapsed++
          await clock.advanceByAsync(Duration.seconds(1))
        } else if (step.type === 'join') join(step.caller)
        else sources[step.caller]?.abort('interrupted')
        await check()
      }
      // Completes, once nothing runs for ever.
      for (let open = calls.filter(({ settled }) => !settled); open.length > 0;) {
        for (const call of open) call.settle(false)
        await check()
        open = calls.filter(({ settled }) => !settled)
      }
      // ReportStands. A caller that comes last, and has no signal, still receives the first report.
      join(sources.length)
      await check()
      expect(shutdown.snapshot().state).toBe('complete')
    }),
    { numRuns: 500 },
  )
})
