import { describe, expect, it } from '@fixture/test-runner'
import { Deadline, Duration } from '@resilience/time'
import { createVirtualClock } from '@resilience/time/testing'
import {
  CancellationError,
  createCancellationScope,
  DeadlineExceededError,
  ScopeDisposedError,
} from '../src/index.js'

const second = Duration.seconds(1)

function expiringScope() {
  const clock = createVirtualClock()
  const scope = createCancellationScope({ deadline: Deadline.after(second, clock), time: clock })
  return { clock, scope }
}

describe('cancellation source', () => {
  it('is absent while the scope is active', () => {
    expect(createCancellationScope().cancellation).toBe(undefined)
  })

  it.each([undefined, false, 0, '', null])('reports an external abort with %j', (reason) => {
    const external = new AbortController()
    const options = { signal: external.signal }
    const active = createCancellationScope(options)
    external.abort(reason)
    const externalReason: unknown = external.signal.reason
    const expected = { source: 'external', reason: externalReason }
    expect(active.cancellation).toEqual(expected)
    expect(createCancellationScope(options).cancellation).toEqual(expected)
  })

  it.each([false, 0, '', null])('reports explicit cancellation with %j', (reason) => {
    const scope = createCancellationScope()
    scope.cancel(reason)
    expect(scope.cancellation).toEqual({ source: 'explicit', reason })
  })

  it('reports explicit cancellation without a reason', () => {
    const scope = createCancellationScope()
    scope.cancel()
    expect(scope.cancellation?.source).toBe('explicit')
    expect(scope.cancellation?.reason).toBeInstanceOf(CancellationError)
  })

  it('reports disposal once and keeps it through later requests', () => {
    const scope = createCancellationScope()
    scope.dispose()
    const first = scope.cancellation
    expect(first?.source).toBe('disposal')
    expect(first?.reason).toBeInstanceOf(ScopeDisposedError)
    scope.dispose()
    scope.cancel('later')
    expect(scope.cancellation).toBe(first)
  })

  it('reports deadline enforcement on delivery, on observation and at creation', () => {
    const { clock, scope } = expiringScope()
    clock.advanceBy(second)
    expect(scope.cancellation?.source).toBe('deadline')
    expect(scope.cancellation?.reason).toBe(scope.signal.reason)

    let now = clock.monotonicNow()
    const late = { monotonicNow: () => now, schedule: () => ({ cancel() {} }) }
    const deadline = Deadline.after(second, late)
    const observed = createCancellationScope({ deadline, time: late })
    expect(observed.cancellation).toBe(undefined)
    now = now.add(second)
    expect(observed.cancellation?.source).toBe('deadline')
    expect(createCancellationScope({ deadline, time: late }).cancellation?.source).toBe('deadline')
  })

  it('distinguishes a supplied DeadlineExceededError from expiry', () => {
    const reason = new DeadlineExceededError()
    const external = new AbortController()
    const followed = createCancellationScope({ signal: external.signal })
    external.abort(reason)
    expect(followed.cancellation).toEqual({ source: 'external', reason })
    expect(followed.cancellation?.reason).toBe(reason)

    const explicit = createCancellationScope()
    explicit.cancel(reason)
    expect(explicit.cancellation?.source).toBe('explicit')

    const { clock, scope } = expiringScope()
    clock.advanceBy(second)
    const relayed = createCancellationScope({ signal: scope.signal })
    expect(relayed.cancellation?.source).toBe('external')
    expect(relayed.cancellation?.reason).toBe(scope.signal.reason)
  })
})

describe('source propagation', () => {
  it.each(['explicit', 'external', 'deadline', 'disposal'])(
    'gives descendants the %s source and reason of their ancestor',
    (source) => {
      const clock = createVirtualClock()
      const external = new AbortController()
      const root = createCancellationScope({
        signal: external.signal,
        deadline: Deadline.after(second, clock),
        time: clock,
      })
      const leaf = createCancellationScope({ parent: createCancellationScope({ parent: root }) })
      if (source === 'explicit') root.cancel('stop')
      else if (source === 'external') external.abort('stop')
      else if (source === 'deadline') clock.advanceBy(second)
      else root.dispose()
      expect(root.cancellation?.source).toBe(source)
      expect(leaf.cancellation?.source).toBe(source)
      expect(leaf.cancellation?.reason).toBe(root.signal.reason)
      if (source === 'disposal') return
      expect(createCancellationScope({ parent: leaf }).cancellation).toEqual(root.cancellation)
    },
  )

  it('keeps a descendant source that won before its ancestor was cancelled', () => {
    const root = createCancellationScope()
    const child = createCancellationScope({ parent: root })
    child.cancel('child')
    root.dispose()
    expect(child.cancellation).toEqual({ source: 'explicit', reason: 'child' })
    expect(root.cancellation?.source).toBe('disposal')
  })

  it.each(['explicit', 'external', 'deadline', 'disposal'])(
    'keeps the %s source when listeners compete to cancel',
    (source) => {
      const clock = createVirtualClock()
      const external = new AbortController()
      const root = createCancellationScope({
        signal: external.signal,
        deadline: Deadline.after(second, clock),
        time: clock,
      })
      const child = createCancellationScope({ parent: root })
      const observed: unknown[] = []
      for (const scope of [child, root]) {
        scope.signal.addEventListener('abort', () => {
          external.abort('competing')
          child.cancel('competing')
          root.dispose()
          observed.push(child.cancellation?.source, root.cancellation?.source)
        })
      }
      if (source === 'explicit') root.cancel(false)
      else if (source === 'external') external.abort(false)
      else if (source === 'deadline') clock.advanceBy(second)
      else root.dispose()
      expect(observed).toEqual([source, source, source, source])
      expect(child.cancellation).toBe(root.cancellation)
    },
  )

  it.each(['cancel', 'dispose'] as const)('reports an unobserved expiry over a later %s', (end) => {
    let now = createVirtualClock().monotonicNow()
    const late = { monotonicNow: () => now, schedule: () => ({ cancel() {} }) }
    const scope = createCancellationScope({ deadline: Deadline.after(second, late), time: late })
    now = now.add(second)
    scope[end]()
    expect(scope.cancellation?.source).toBe('deadline')
  })

  it.each(['cancel', 'dispose'] as const)(
    'attributes a descendant to its own unobserved expiry over a later %s of its parent',
    (end) => {
      let now = createVirtualClock().monotonicNow()
      const late = { monotonicNow: () => now, schedule: () => ({ cancel() {} }) }
      const parent = createCancellationScope({ time: late })
      const child = createCancellationScope({ parent, deadline: Deadline.after(second, late) })
      const grandchild = createCancellationScope({ parent: child })
      now = now.add(second)
      parent[end]()
      expect(parent.cancellation?.source).toBe(end === 'cancel' ? 'explicit' : 'disposal')
      expect(child.cancellation?.source).toBe('deadline')
      expect(grandchild.cancellation).toBe(child.cancellation)
    },
  )

  it('gives a descendant the reason of its own unobserved expiry when its parent also expires', () => {
    let now = createVirtualClock().monotonicNow()
    const late = { monotonicNow: () => now, schedule: () => ({ cancel() {} }) }
    const deadline = Deadline.after(Duration.seconds(2), late)
    const parent = createCancellationScope({ deadline, time: late })
    const child = createCancellationScope({ parent, deadline: Deadline.after(second, late) })
    const sibling = createCancellationScope({ parent })
    now = now.add(Duration.seconds(2))
    expect(parent.cancellation?.source).toBe('deadline')
    expect(sibling.cancellation).toBe(parent.cancellation)
    expect(child.cancellation?.source).toBe('deadline')
    expect(child.cancellation?.reason).not.toBe(parent.cancellation?.reason)
  })

  it('attributes a descendant to its own signal when that signal aborted first', () => {
    const inner = new AbortController()
    const root = createCancellationScope()
    const child = createCancellationScope({ parent: root, signal: inner.signal })
    inner.signal.addEventListener('abort', () => root.cancel('root'))
    inner.abort('inner')
    expect(child.cancellation).toEqual({ source: 'external', reason: 'inner' })
    expect(root.cancellation).toEqual({ source: 'explicit', reason: 'root' })
  })

  it('does not let a holder rewrite the recorded cancellation', () => {
    const root = createCancellationScope()
    const child = createCancellationScope({ parent: root })
    root.cancel('stop')
    expect(Object.isFrozen(child.cancellation)).toBe(true)
  })
})
