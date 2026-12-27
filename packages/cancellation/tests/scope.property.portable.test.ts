import { array, assert, constant, integer, nat, oneof, option, property, record } from 'fast-check'
import { describe, expect, it } from '@fixture/test-runner'
import { Deadline, Duration } from '@resilience/time'
import { createVirtualClock } from '@resilience/time/testing'
import {
  createCancellationScope,
  DeadlineExceededError,
  ScopeDisposedError,
  type CancellationScope,
  type CancellationSource,
} from '../src/index.js'

const SIGNALS = 3
const ms = (value: number) => Duration.milliseconds(value)
const signalIndex = nat(SIGNALS - 1)
/** Selects among the scopes that exist when the step runs. */
const scopeIndex = nat(7)

const step = oneof(
  {
    weight: 4,
    arbitrary: record({
      type: constant('create'),
      parent: option(scopeIndex, { nil: undefined }),
      signal: option(signalIndex, { nil: undefined }),
      budget: option(integer({ min: 1, max: 6 }), { nil: undefined }),
    }),
  },
  { weight: 1, arbitrary: record({ type: constant('cancel'), scope: scopeIndex }) },
  { weight: 1, arbitrary: record({ type: constant('dispose'), scope: scopeIndex }) },
  { weight: 1, arbitrary: record({ type: constant('read'), scope: scopeIndex }) },
  { weight: 1, arbitrary: record({ type: constant('abort'), signal: signalIndex }) },
  {
    weight: 1,
    arbitrary: record({ type: constant('elapse'), time: integer({ min: 1, max: 4 }) }),
  },
  { weight: 1, arbitrary: record({ type: constant('deliver timers') }) },
)

/** A clock whose timers wait for `deliver`, as they do while a host's event loop is blocked. */
function createLateClock() {
  const clock = createVirtualClock()
  const timers = new Map<symbol, { readonly due: number; readonly callback: () => void }>()
  let now = 0
  return {
    time: {
      monotonicNow: () => clock.monotonicNow(),
      schedule(delay: Duration, callback: () => void) {
        const id = Symbol('timer')
        timers.set(id, { due: now + Number(delay.nanoseconds / 1_000_000n), callback })
        return { cancel: () => void timers.delete(id) }
      },
    },
    get now() {
      return now
    },
    get pendingTimerCount() {
      return timers.size
    },
    elapse(time: number) {
      now += time
      clock.advanceBy(ms(time))
    },
    deliver() {
      for (const [id, { due, callback }] of timers) {
        if (due <= now && timers.delete(id)) callback()
      }
    },
  }
}

interface Expected {
  readonly source: CancellationSource
  /** Absent if the package supplies the reason. */
  readonly reason?: string
}

/** What the documented rules say about one scope, applied to the whole tree as each step happens. */
interface ModelScope {
  readonly scope: CancellationScope
  readonly parent: ModelScope | undefined
  readonly signal: AbortController | undefined
  readonly due: number
  isDisposed: boolean
  cancellation: Expected | undefined
}

function isWithin(scope: ModelScope | undefined, ancestor: ModelScope): boolean {
  return scope !== undefined && (scope === ancestor || isWithin(scope.parent, ancestor))
}

function expectMatches({ scope, cancellation: expected }: ModelScope): void {
  const { cancellation, signal } = scope
  expect(cancellation?.source).toBe(expected?.source)
  expect(signal.aborted).toBe(expected !== undefined)
  if (!cancellation || !expected) return
  expect(signal.reason).toBe(cancellation.reason)
  if (expected.source === 'deadline') {
    expect(cancellation.reason).toBeInstanceOf(DeadlineExceededError)
  } else if (expected.source === 'disposal') {
    expect(cancellation.reason).toBeInstanceOf(ScopeDisposedError)
  } else {
    expect(cancellation.reason).toBe(expected.reason)
  }
}

describe('Cancellation scope properties', () => {
  it('matches a model of the tree, whenever timers arrive and whichever scopes are read', async () => {
    await assert(
      property(array(step, { maxLength: 14 }), (steps) => {
        const clock = createLateClock()
        const { time } = clock
        const controllers = Array.from({ length: SIGNALS }, () => new AbortController())
        const scopes: ModelScope[] = []
        const select = (index: number) => scopes[index % scopes.length]
        const cancelWithin = (ancestor: ModelScope, cancellation: Expected) => {
          for (const scope of scopes) {
            if (isWithin(scope, ancestor)) scope.cancellation ??= cancellation
          }
        }

        for (const [index, action] of steps.entries()) {
          const reason = `step ${index}`
          switch (action.type) {
            case 'create': {
              const parent = action.parent === undefined ? undefined : select(action.parent)
              const signal = action.signal === undefined ? undefined : controllers[action.signal]
              const create = () =>
                createCancellationScope({
                  parent: parent?.scope,
                  signal: signal?.signal,
                  deadline:
                    action.budget === undefined
                      ? undefined
                      : Deadline.after(ms(action.budget), time),
                  time,
                })
              if (scopes.some((scope) => scope.isDisposed && isWithin(parent, scope))) {
                expect(create).toThrow(ScopeDisposedError)
                break
              }
              // An aborted signal outranks an expiry that nobody has observed on the parent.
              if (parent && signal?.signal.aborted === true) expectMatches(parent)
              const preAborted: Expected | undefined =
                signal?.signal.aborted === true
                  ? { source: 'external', reason: String(signal.signal.reason) }
                  : undefined
              scopes.push({
                scope: create(),
                parent,
                signal,
                due: Math.min(
                  parent?.due ?? Infinity,
                  action.budget === undefined ? Infinity : clock.now + action.budget,
                ),
                isDisposed: false,
                cancellation: parent?.cancellation ?? preAborted,
              })
              break
            }
            case 'cancel': {
              const target = select(action.scope)
              if (!target) break
              cancelWithin(target, { source: 'explicit', reason })
              target.scope.cancel(reason)
              break
            }
            case 'dispose': {
              const target = select(action.scope)
              if (!target) break
              cancelWithin(target, { source: 'disposal' })
              target.isDisposed = true
              target.scope.dispose()
              break
            }
            case 'read': {
              const target = select(action.scope)
              if (target) expectMatches(target)
              break
            }
            case 'abort': {
              const controller = controllers[action.signal]
              if (!controller || controller.signal.aborted) break
              for (const scope of scopes) {
                if (scope.signal === controller) cancelWithin(scope, { source: 'external', reason })
              }
              controller.abort(reason)
              break
            }
            case 'elapse':
              clock.elapse(action.time)
              for (const scope of scopes) {
                if (scope.due <= clock.now) scope.cancellation ??= { source: 'deadline' }
              }
              break
            case 'deliver timers':
              clock.deliver()
              break
          }
        }

        for (const scope of scopes) expectMatches(scope)
        for (const { scope } of scopes) scope.dispose()
        expect(clock.pendingTimerCount).toBe(0)
      }),
      { numRuns: 500 },
    )
  })
})
