import { expect, it } from '@fixture/test-runner'
import {
  createCancellationScope,
  ScopeDisposedError,
  type CancellationScope,
} from '@resiliencejs/cancellation'
import { Deadline, type TimeSource } from '@resiliencejs/time'
import { Singleflight, type FlightContext } from '../src/index.js'
import { interruption } from './interruption-source.js'
import { lateClock, lateScope, second } from './late-clock.js'
import { microtasks } from './microtasks.js'

/** The result or the rejection reason. */
function outcomeOf(wait: Promise<unknown>): Promise<unknown> {
  return wait.catch((reason: unknown) => reason)
}

function unexpected(): never {
  throw new Error('This work should not have run')
}

it('shares one execution between the callers of a key, and its result by reference', async () => {
  const flights = new Singleflight<string, { readonly name: string }>()
  const gate = Promise.withResolvers<{ readonly name: string }>()
  const started: string[] = []
  const load = (caller: string) => () => {
    started.push(caller)
    return gate.promise
  }
  const calls = ['first', 'second', 'third'].map((caller) => flights.run('ada', load(caller)))
  expect(started).toEqual(['first'])
  const user = { name: 'Ada' }
  gate.resolve(user)
  for (const result of await Promise.all(calls)) expect(result).toBe(user)
  expect(started).toEqual(['first'])
})

it.each(['throws', 'rejects'] as const)(
  'shares the original error when the work %s, then starts again',
  async (how) => {
    const flights = new Singleflight<string, string>()
    const error = new Error('unavailable')
    const fail = () => {
      if (how === 'throws') throw error
      return Promise.reject(error)
    }
    const calls = [flights.run('ada', fail), flights.run('ada', unexpected)]
    for (const reason of await Promise.all(calls.map(outcomeOf))) expect(reason).toBe(error)
    expect(await flights.run('ada', () => 'recovered')).toBe('recovered')
  },
)

it('keeps no result, so a caller who learns of one can start the next', async () => {
  const flights = new Singleflight<string, number>()
  let version = 0
  const load = () => ++version
  // Work without a promise is shared in the same way.
  const calls = [flights.run('a', load), flights.run('a', load)]
  const next = calls[0]?.then(() => flights.run('a', load))
  expect(await Promise.all(calls)).toEqual([1, 1])
  expect(await next).toBe(2)
  expect(await flights.run('a', load)).toBe(3)
})

it('runs different keys independently', async () => {
  const flights = new Singleflight<string, string>()
  const gate = Promise.withResolvers<string>()
  const stuck = flights.run('stuck', () => gate.promise)
  expect(await flights.run('other', () => 'other')).toBe('other')
  await expect(flights.run('failing', () => Promise.reject('failed'))).rejects.toBe('failed')
  gate.resolve('released')
  expect(await stuck).toBe('released')
})

it('compares keys as a Map does', async () => {
  const flights = new Singleflight<unknown, number>()
  const [first, other] = [{ id: 1 }, { id: 1 }]
  let started = 0
  const count = () => Promise.resolve(++started)
  const keys = [first, other, 1, '1', NaN, 0, undefined, null]
  const same = [first, other, 1, '1', Number.NaN, -0, undefined, null]
  const calls = [...keys, ...same].map((key) => flights.run(key, count))
  expect(await Promise.all(calls)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 1, 2, 3, 4, 5, 6, 7, 8])
})

it('reserves the key before the work can use it', async () => {
  const flights = new Singleflight<string, string>()
  const inner: Promise<string>[] = []
  const outer = flights.run('ada', () => {
    // It must not wait for this, because the outcome depends on itself.
    inner.push(flights.run('ada', unexpected))
    return 'outer'
  })
  expect(await outer).toBe('outer')
  expect(await Promise.all(inner)).toEqual(['outer'])
})

it.each([
  ['signal', 0],
  ['signal', 1],
  ['scope', 0],
  ['scope', 1],
] as const)(
  'interrupts only the wait of the caller who leaves by its %s (caller %s)',
  async (kind, leaver) => {
    const flights = new Singleflight<string, string>()
    const gate = Promise.withResolvers<string>()
    const sources = [interruption(kind), interruption(kind), interruption(kind)]
    const signals: AbortSignal[] = []
    const calls = sources.map(({ options }) =>
      flights.run(
        'ada',
        ({ signal }) => {
          signals.push(signal)
          return gate.promise
        },
        options,
      ),
    )
    sources[leaver]?.interrupt('left')
    expect(await outcomeOf(calls[leaver] ?? unexpected())).toBe('left')
    // The work continues undisturbed, and later callers still join it.
    calls.push(flights.run('ada', unexpected))
    expect(signals.map(({ aborted }) => aborted)).toEqual([false])
    gate.resolve('Ada')
    const outcomes = await Promise.all(calls.map(outcomeOf))
    expect(outcomes).toEqual(outcomes.map((_, index) => (index === leaver ? 'left' : 'Ada')))
    expect(outcomes).toHaveLength(4)
  },
)

it('keeps the key until the work finishes, even if every caller has left', async () => {
  const flights = new Singleflight<string, string>()
  const gate = Promise.withResolvers<string>()
  const { options, interrupt } = interruption('signal')
  const left = flights.run('ada', () => gate.promise, options)
  interrupt('left')
  expect(await outcomeOf(left)).toBe('left')
  const late = flights.run('ada', unexpected)
  gate.resolve('Ada')
  expect(await late).toBe('Ada')
  expect(await flights.run('ada', () => 'fresh')).toBe('fresh')
})

it('calls no work for a caller that was already interrupted', async () => {
  const flights = new Singleflight<string, string>()
  const started: string[] = []
  const load = (caller: string) => () => {
    started.push(caller)
    return caller
  }
  const { scope, expire } = lateScope()
  expire()
  const waits = [
    flights.run('ada', load('aborted'), { signal: AbortSignal.abort('before') }),
    flights.run('ada', load('expired'), { scope }),
    // The refused calls left the key free.
    flights.run('ada', load('fresh')),
  ]
  expect(started).toEqual(['fresh'])
  expect(await Promise.all(waits.map(outcomeOf))).toEqual([
    'before',
    scope.cancellation?.reason,
    'fresh',
  ])
})

it('rejects invalid options without calling the work or reserving the key', async () => {
  const flights = new Singleflight<string, string>()
  const started: string[] = []
  const load = (caller: string) => () => {
    started.push(caller)
    return caller
  }
  const invalid = [
    flights.run('ada', load('signal'), { signal: {} as AbortSignal }),
    flights.run('ada', load('scope'), { scope: {} as CancellationScope }),
  ]
  const fresh = flights.run('ada', load('fresh'))
  expect(started).toEqual(['fresh'])
  for (const reason of await Promise.all(invalid.map(outcomeOf))) {
    expect(reason).toBeInstanceOf(TypeError)
  }
  expect(await fresh).toBe('fresh')
})

it('rejects with the error of a clock that fails as the wait starts, and leaves the key free', async () => {
  const flights = new Singleflight<string, string>()
  const { time } = lateClock()
  const failure = new Error('clock')
  let failing = false
  const faulty: TimeSource = {
    ...time,
    monotonicNow() {
      if (failing) throw failure
      return time.monotonicNow()
    },
  }
  const deadline = Deadline.after(second, faulty)
  const scope = createCancellationScope({ deadline, time: faulty })
  failing = true
  const started: string[] = []
  const failed = flights.run('ada', () => started.push('failed').toString(), { scope })
  expect(await outcomeOf(failed)).toBe(failure)
  expect(started).toEqual([])
  expect(await flights.run('ada', () => 'fresh')).toBe('fresh')
})

it('gives the work nothing that could cancel it for every caller', async () => {
  const flights = new Singleflight<string, readonly string[]>()
  const members = await flights.run('ada', (context) =>
    ['signal', 'cancel', 'dispose'].filter((name) => name in context),
  )
  expect(members).toEqual(['signal'])
})

it('starts the work when its caller is interrupted while calling it', async () => {
  const flights = new Singleflight<string, string>()
  const { options, interrupt } = interruption('scope')
  const interrupted = flights.run(
    'ada',
    () => {
      interrupt('during')
      return Promise.resolve('Ada')
    },
    options,
  )
  const other = flights.run('ada', unexpected)
  expect(await outcomeOf(interrupted)).toBe('during')
  expect(await other).toBe('Ada')
})

it('ends the signal of the work once it finishes', async () => {
  const flights = new Singleflight<string, AbortSignal>()
  const signal = await flights.run('ada', (context) => {
    expect(context.signal.aborted).toBe(false)
    return context.signal
  })
  expect(signal.aborted).toBe(true)
  expect(signal.reason).toBeInstanceOf(ScopeDisposedError)
})

it('gives work left running an ended signal even if it first reads it after the flight finished', async () => {
  const flights = new Singleflight<string, FlightContext>()
  const context = await flights.run('ada', (received) => received)
  // Another flight for the key does not bring the signal back.
  const next = flights.run('ada', (received) => received)
  expect(context.signal.reason).toBeInstanceOf(ScopeDisposedError)
  expect(context.signal).toBe(context.signal)
  await next
})

it('reports a deadline that expired before the work finished even if its timer is late', async () => {
  const flights = new Singleflight<string, string>()
  const gate = Promise.withResolvers<string>()
  const { scope, expire } = lateScope()
  const late = flights.run('ada', () => gate.promise, { scope })
  const other = flights.run('ada', unexpected)
  expire()
  gate.resolve('Ada')
  expect(await outcomeOf(late)).toBe(scope.cancellation?.reason)
  expect(await other).toBe('Ada')
})

it('starts a fresh flight for a listener that runs as the last one finishes', async () => {
  const flights = new Singleflight<string, string>()
  const gate = Promise.withResolvers<string>()
  const { scope, expire } = lateScope()
  const again: Promise<string>[] = []
  scope.signal.addEventListener('abort', () => {
    again.push(flights.run('ada', () => gate.promise.then(() => 'second')))
  })
  const waits = [
    flights.run('ada', () => gate.promise, { scope }),
    flights.run('ada', unexpected),
  ].map(outcomeOf)
  expire()
  gate.resolve('first')
  expect(await Promise.all(waits)).toEqual([scope.cancellation?.reason, 'first'])
  // The end of the first flight leaves its replacement alone.
  expect(again).toHaveLength(1)
  expect(await again[0]).toBe('second')
})

it('joins the flight that a listener starts while a call is starting', async () => {
  const flights = new Singleflight<string, string>()
  const { scope, expire } = lateScope()
  const nested: Promise<string>[] = []
  scope.signal.addEventListener('abort', () => {
    nested.push(flights.run('ada', () => microtasks(3).then(() => 'nested')))
  })
  expire()
  const interrupted = flights.run('ada', unexpected, { scope })
  const next = flights.run('ada', unexpected)
  expect(await outcomeOf(interrupted)).toBe(scope.cancellation?.reason)
  expect(await Promise.all([...nested, next])).toEqual(['nested', 'nested'])
})

it('interrupts every caller of a shared scope while another keeps waiting', async () => {
  const flights = new Singleflight<string, string>()
  const gate = Promise.withResolvers<string>()
  const scope = createCancellationScope()
  const shared = [1, 2, 3].map(() => flights.run('ada', () => gate.promise, { scope }))
  const other = flights.run('ada', unexpected)
  scope.cancel('stopped')
  expect(await Promise.all(shared.map(outcomeOf))).toEqual(['stopped', 'stopped', 'stopped'])
  gate.resolve('Ada')
  expect(await other).toBe('Ada')
})
