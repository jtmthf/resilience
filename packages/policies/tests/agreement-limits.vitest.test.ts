// The kernel creates the operation around work under a timeout only once something needs it.
// Supplying a runtime makes it create the operation first. Fake timers control when each limit
// expires, so that both can be compared to the exact microtask. Without a limit, repeated work
// settles sooner when the operation is deferred (ADR 0020), so every pipeline here has one.
import { array, assert, boolean, constantFrom, integer, property, record } from 'fast-check'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DeadlineExceededError } from '@resiliencejs/cancellation'
import {
  AttributeKey,
  compose,
  readOnly,
  type AttemptContext,
  type Policy,
} from '@resiliencejs/execution'
import { fixed, immediate } from '@resiliencejs/schedule'
import { fallback, fallbackValue, retry, timeout } from '../src/index.js'

const LIMIT_MS = 4
const TURNS_PER_STEP = 40
const STEPS = 40

const reads = ['nothing', 'signal', 'deadline', 'attempt', 'derived', 'everything'] as const
const key = new AttributeKey<string>('test.key')

const call = record({
  ending: constantFrom('resolve', 'reject', 'return', 'throw', 'hang', 'stop when aborted'),
  // Falls before, at and after the limit.
  delay: integer({ min: 0, max: LIMIT_MS + 2 }),
  readsFirst: constantFrom(...reads),
  readsLast: constantFrom(...reads),
  readsWhenAborted: boolean(),
  blocks: constantFrom(0, 0, 0, LIMIT_MS, LIMIT_MS + 1),
  // Another microtask can hold the thread between the end of the work and its outcome.
  blocksNext: constantFrom(0, 0, 0, LIMIT_MS, LIMIT_MS + 1),
  defers: boolean(),
})
type Call = typeof call extends { generate: (...args: never) => { value: infer Value } }
  ? Value
  : never

const scenario = record({
  outer: array(constantFrom('retry', 'slow retry', 'fallback', 'provider', 'timeout'), {
    maxLength: 3,
  }),
  calls: array(call, { minLength: 1, maxLength: 4 }),
})
type Scenario = typeof scenario extends { generate: (...args: never) => { value: infer Value } }
  ? Value
  : never

function createPolicy(kind: string): Policy<unknown> {
  switch (kind) {
    case 'retry':
      return retry({ schedule: immediate() })
    case 'slow retry':
      return retry({ schedule: fixed('2ms') })
    case 'fallback':
      return fallbackValue('supplied')
    case 'provider':
      return fallback(() => Promise.reject(new Error('provider')))
    default:
      return timeout('9ms')
  }
}

function describeError(error: unknown): unknown {
  return error instanceof Error ? [error.name, error.message, describeError(error.cause)] : error
}

let now = 0

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  vi.stubGlobal('performance', { now: () => now })
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

async function trace({ outer, calls }: Scenario, isDeferred: boolean) {
  const log: unknown[] = []
  let turn = 0
  let isSettled = false
  let count = 0
  const start = now
  const note = (...entry: unknown[]): void => {
    log.push([now - start, turn, ...entry])
  }
  /** Reads members of a context, some of which create the operation if nothing has yet. */
  const readFrom =
    (context: AttemptContext) =>
    (what: Call['readsFirst'], when: string): void => {
      const isEverything = what === 'everything'
      if (what === 'signal' || isEverything) {
        const { signal } = context
        note(when, 'signal', signal.aborted, describeError(signal.reason))
      }
      if (what === 'deadline' || isEverything) {
        note(when, 'deadline', context.deadline.remaining()?.nanoseconds)
      }
      if (what === 'derived' || isEverything) {
        const derived = context.withAttribute(key, when)
        note(when, 'derived', derived.signal === context.signal, derived.attributes.get(key))
        note(when, 'derived', derived.deadline.remaining()?.nanoseconds)
      }
      if (what === 'attempt' || isEverything) {
        const { attempt, operation } = context
        note(when, 'attempt', attempt.number, attempt.type, operation.name)
      }
    }
  const work = (context: AttemptContext): unknown => {
    const current = calls[Math.min(count, calls.length - 1)] ?? expect.unreachable()
    const id = ++count
    const read = readFrom(context)
    note('called', id)
    read(current.readsFirst, `first ${id}`)
    if (current.defers) context.defer(() => note('cleaned', id))
    if (current.readsWhenAborted || current.ending === 'stop when aborted') {
      const { signal } = context
      signal.addEventListener('abort', () => {
        note('aborted', id, describeError(signal.reason))
        if (current.readsWhenAborted) read('everything', `aborted ${id}`)
      })
    }
    now += current.blocks
    if (current.blocksNext > 0) {
      queueMicrotask(() => {
        now += current.blocksNext
      })
    }
    if (current.ending === 'return') return id
    if (current.ending === 'throw') throw new Error(`call ${id}`)
    return new Promise((resolve, reject) => {
      if (current.ending === 'hang') return
      if (current.ending === 'stop when aborted') {
        const { signal } = context
        if (signal.aborted) reject(signal.reason)
        else signal.addEventListener('abort', () => reject(signal.reason))
        return
      }
      setTimeout(() => {
        read(current.readsLast, `last ${id}`)
        if (current.ending === 'resolve') resolve(id)
        else reject(new Error(`call ${id}`))
      }, current.delay)
    })
  }
  const policies = [...outer.map(createPolicy), timeout(`${LIMIT_MS}ms`)]
  compose(...policies)
    .execute(work, {
      semantics: readOnly({ concurrencySafe: true }),
      name: 'load',
      runtime: isDeferred ? undefined : {},
    })
    .then(
      (value) => note('fulfilled', value),
      (error: unknown) => note('rejected', describeError(error)),
    )
    .finally(() => {
      isSettled = true
    })
  const takeTurns = async (): Promise<void> => {
    for (turn = 0; turn < TURNS_PER_STEP; turn++) await Promise.resolve()
    turn = -1
  }
  for (let step = 0; step < STEPS; step++) {
    await takeTurns()
    if (isSettled && vi.getTimerCount() === 0) break
    now++
    vi.advanceTimersByTime(1)
  }
  // Work that the last timers continued must not run on into the next trace.
  await takeTurns()
  const pending = vi.getTimerCount()
  vi.clearAllTimers()
  return { log, pending }
}

it('acts at the same moments whether or not the operation exists from the start', async () => {
  await assert(
    property(scenario, async (generated) => {
      expect(await trace(generated, true)).toEqual(await trace(generated, false))
    }),
    { numRuns: 1_500 },
  )
}, 30_000)

it.each([
  ['deferred', undefined],
  ['created first', {}],
])('starts no work whose budget has already run out when %s', async (_name, runtime) => {
  // Every reading finds that more time has passed than the budget allows.
  vi.stubGlobal('performance', { now: () => ++now })
  const work = vi.fn<(context: AttemptContext) => string>(() => 'value')
  const running = compose(timeout('1us')).execute(work, { runtime })
  await expect(running).rejects.toThrow(DeadlineExceededError)
  expect(work).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})
