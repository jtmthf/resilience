import { expect, it } from '@fixture/test-runner'
import { createCancellationScope, type CancellationScope } from '../src/index.js'

it('keeps following an external signal after an earlier scope detaches', () => {
  const external = new AbortController()
  createCancellationScope({ signal: external.signal }).dispose()
  const scope = createCancellationScope({ signal: external.signal })
  external.abort('stop')
  expect(scope.signal.reason).toBe('stop')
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
  const observed: boolean[][] = []
  root.signal.addEventListener('abort', () => observed.push(signals.map(({ aborted }) => aborted)))
  root.cancel()
  expect(observed).toEqual([[true, true]])
})

it('catches a sibling up with its descendants when a listener reads its signal', () => {
  const root = createCancellationScope()
  const observed: [string, unknown][] = []
  const branches: CancellationScope[] = [0, 1].map(() => createCancellationScope({ parent: root }))
  for (const [index, branch] of branches.entries()) {
    const leaf = createCancellationScope({ parent: branch }).signal
    branch.signal.addEventListener('abort', () => observed.push(['leaf first', leaf.aborted]))
    const sibling = branches[1 - index]
    leaf.addEventListener('abort', () => observed.push(['sibling', sibling?.signal.reason]))
  }
  const saved = branches.map(({ signal }) => signal)
  root.cancel('stop')
  expect(observed).toHaveLength(4)
  expect(observed).not.toContainEqual(['leaf first', false])
  expect(observed.filter(([, reason]) => reason === 'stop')).toHaveLength(2)
  expect(saved.every(({ reason }) => reason === 'stop')).toBe(true)
})

it('reports an external cancellation inside the external signal own listeners', () => {
  const external = new AbortController()
  const root = createCancellationScope({ signal: external.signal })
  const child = createCancellationScope({ parent: root })
  const observed: unknown[][] = []
  external.signal.addEventListener('abort', () => {
    child.cancel('competing')
    observed.push([child.signal.reason, createCancellationScope({ parent: child }).signal.reason])
  })
  external.abort('first')
  expect(observed).toEqual([['first', 'first']])
  expect(root.signal.reason).toBe('first')
})

it.each(['outer', 'inner'])('keeps the first of two nested external aborts, %s first', (first) => {
  const outer = new AbortController()
  const inner = new AbortController()
  const root = createCancellationScope({ signal: outer.signal })
  const scopes = [0, 1].map(() => createCancellationScope({ parent: root, signal: inner.signal }))
  const saved = [root, ...scopes].map(({ signal }) => signal)
  const [earlier, later] = first === 'outer' ? [outer, inner] : [inner, outer]
  earlier.signal.addEventListener('abort', () => later.abort('later'))
  earlier.abort('earlier')
  expect(saved.every(({ aborted }) => aborted)).toBe(true)
  expect(scopes.map(({ signal }): unknown => signal.reason)).toEqual(['earlier', 'earlier'])
  expect(root.signal.reason).toBe(first === 'outer' ? 'earlier' : 'later')
})
