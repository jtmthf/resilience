import { expect, it, vi } from 'vitest'
import { Deadline, Duration } from '@resilience/time'
import { createVirtualClock } from '@resilience/time/testing'
import { createCancellationScope, type CancellationScope } from '../src/index.js'

/** Counts the any() dependents Node.js records on a signal, which it drops only after GC. */
function dependents(signal: AbortSignal): number {
  const symbol = Object.getOwnPropertySymbols(signal).find(
    ({ description }) => description === 'kDependantSignals',
  )
  if (symbol === undefined) return 0
  return (signal as unknown as Record<symbol, Set<unknown> | undefined>)[symbol]?.size ?? 0
}

it('leaves nothing per finished scope on a live parent or external signal', () => {
  const control = new AbortController()
  const composed = [AbortSignal.any([control.signal]), AbortSignal.any([control.signal])]
  expect(dependents(control.signal)).toBe(composed.length)

  const external = new AbortController()
  const parent = createCancellationScope()
  for (let index = 0; index < 1_000; index += 1) {
    const scope = createCancellationScope({ parent, signal: external.signal })
    if (index % 2 === 0) scope.dispose()
    else scope.cancel()
  }
  expect(dependents(external.signal)).toBeLessThanOrEqual(1)
  expect(dependents(parent.signal)).toBe(0)
})

it('keeps following an external signal after an earlier scope detaches', () => {
  const external = new AbortController()
  createCancellationScope({ signal: external.signal }).dispose()
  const scope = createCancellationScope({ signal: external.signal })
  external.abort('stop')
  expect(scope.signal.reason).toBe('stop')
})

it('releases deadline timers and external subscriptions on expiry', () => {
  const clock = createVirtualClock()
  const external = new AbortController()
  const parent = createCancellationScope()
  for (let index = 0; index < 1_000; index += 1) {
    createCancellationScope({
      parent,
      signal: external.signal,
      deadline: Deadline.after(Duration.seconds(5), clock),
      time: clock,
    })
  }
  expect(clock.pendingTimerCount).toBe(1_000)
  clock.advanceBy(Duration.seconds(5))
  expect(clock.pendingTimerCount).toBe(0)
  expect(dependents(external.signal)).toBeLessThanOrEqual(1)
  expect(dependents(parent.signal)).toBe(0)
})

it('cancels and disposes very deep chains', () => {
  const chain = () => {
    const scopes = [createCancellationScope()]
    for (let depth = 1; depth < 20_000; depth += 1) {
      scopes.push(createCancellationScope({ parent: scopes[depth - 1] }))
    }
    return scopes
  }
  const cancelled = chain()
  cancelled[0]?.cancel('stop')
  expect(cancelled.every(({ signal }) => signal.reason === 'stop')).toBe(true)
  const disposed = chain()
  disposed[0]?.dispose()
  expect(() => createCancellationScope({ parent: disposed.at(-1) })).toThrow('disposed')
})

it('aborts descendants before listeners on an ancestor scope run', () => {
  const root = createCancellationScope()
  const child = createCancellationScope({ parent: root })
  const signals = [createCancellationScope({ parent: child }).signal, child.signal]
  const observed = vi.fn()
  root.signal.addEventListener('abort', () => observed(signals.map(({ aborted }) => aborted)))
  root.cancel()
  expect(observed).toHaveBeenCalledExactlyOnceWith([true, true])
})

it('catches a sibling up with its descendants when a listener reads its signal', () => {
  const root = createCancellationScope()
  const observed = vi.fn()
  const branches: CancellationScope[] = [0, 1].map(() => createCancellationScope({ parent: root }))
  for (const [index, branch] of branches.entries()) {
    const leaf = createCancellationScope({ parent: branch }).signal
    branch.signal.addEventListener('abort', () => observed('leaf first', leaf.aborted))
    const sibling = branches[1 - index]
    leaf.addEventListener('abort', () => observed('sibling', sibling?.signal.reason))
  }
  const saved = branches.map(({ signal }) => signal)
  root.cancel('stop')
  expect(observed).toHaveBeenCalledTimes(4)
  expect(observed).not.toHaveBeenCalledWith('leaf first', false)
  expect(observed.mock.calls.filter(([, reason]) => reason === 'stop')).toHaveLength(2)
  expect(saved.every(({ reason }) => reason === 'stop')).toBe(true)
})

it('reports an external cancellation inside the external signal own listeners', () => {
  const external = new AbortController()
  const root = createCancellationScope({ signal: external.signal })
  const child = createCancellationScope({ parent: root })
  const observed = vi.fn()
  external.signal.addEventListener('abort', () => {
    child.cancel('competing')
    observed(child.signal.reason, createCancellationScope({ parent: child }).signal.reason)
  })
  external.abort('first')
  expect(observed).toHaveBeenCalledExactlyOnceWith('first', 'first')
  expect(root.signal.reason).toBe('first')
})

it.each(['outer', 'inner'])('keeps the first of two nested external aborts, %s first', (first) => {
  const outer = new AbortController()
  const inner = new AbortController()
  const root = createCancellationScope({ signal: outer.signal })
  const scopes = [0, 1].map(() => createCancellationScope({ parent: root, signal: inner.signal }))
  const [earlier, later] = first === 'outer' ? [outer, inner] : [inner, outer]
  earlier.signal.addEventListener('abort', () => later.abort('later'))
  earlier.abort('earlier')
  expect(scopes.map(({ signal }) => signal.reason)).toEqual(['earlier', 'earlier'])
  expect(root.signal.reason).toBe(first === 'outer' ? 'earlier' : 'later')
})
