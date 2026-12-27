import { describe, expect, it } from '@fixture/test-runner'
import {
  CancellationError,
  createCancellationScope,
  ScopeDisposedError,
  type CancellationScope,
} from '../src/index.js'

describe('explicit cancellation', () => {
  it('exposes a native signal that starts active', () => {
    const scope = createCancellationScope()
    expect(scope.signal).toBeInstanceOf(AbortSignal)
    expect(scope.signal.aborted).toBe(false)
  })

  it.each([false, 0, '', null, { stopped: true }])('preserves the first reason %j', (reason) => {
    const scope = createCancellationScope()
    let events = 0
    scope.signal.addEventListener('abort', () => {
      events++
    })
    scope.cancel(reason)
    scope.cancel('later')
    expect(scope.signal.reason).toBe(reason)
    expect(events).toBe(1)
  })

  it('gives reasonless cancellation a stable code', () => {
    const scope = createCancellationScope()
    scope.cancel()
    const reason: unknown = scope.signal.reason
    expect(reason).toBeInstanceOf(CancellationError)
    expect(reason).toMatchObject({ name: 'CancellationError', code: 'ERR_CANCELLED' })
    scope.cancel()
    expect(scope.signal.reason).toBe(reason)
  })
})

describe('composition', () => {
  it('follows an external signal and preserves its native default reason', () => {
    const external = new AbortController()
    const scope = createCancellationScope({ signal: external.signal })
    external.abort()
    scope.cancel('later')
    expect(external.signal.reason).toBeInstanceOf(DOMException)
    expect(scope.signal.reason).toBe(external.signal.reason)
  })

  it('never cancels the external signal', () => {
    const external = new AbortController()
    createCancellationScope({ signal: external.signal }).cancel()
    expect(external.signal.aborted).toBe(false)
  })

  it.each([false, 0, '', null])('starts cancelled by a signal aborted with %j', (reason) => {
    const scope = createCancellationScope({ signal: AbortSignal.abort(reason) })
    expect(scope.signal.aborted).toBe(true)
    expect(scope.signal.reason).toBe(reason)
  })

  it('checks a cancelled parent before an aborted external signal', () => {
    const parent = createCancellationScope()
    parent.cancel('parent')
    const signal = AbortSignal.abort('external')
    expect(createCancellationScope({ parent, signal }).signal.reason).toBe('parent')
    const active = createCancellationScope()
    expect(createCancellationScope({ parent: active, signal }).signal.reason).toBe('external')
  })

  it('still cancels when another listener stops abort event propagation', () => {
    const external = new AbortController()
    external.signal.addEventListener('abort', (event) => event.stopImmediatePropagation())
    const child = createCancellationScope({
      parent: createCancellationScope({ signal: external.signal }),
    })
    external.abort('stop')
    expect(child.signal.reason).toBe('stop')
  })
})

describe('hierarchy', () => {
  it('cancels every descendant with the same reason', () => {
    const root = createCancellationScope()
    const child = createCancellationScope({ parent: root })
    const grandchild = createCancellationScope({ parent: child })
    const reason = { stopped: true }
    root.cancel(reason)
    expect(child.signal.reason).toBe(reason)
    expect(grandchild.signal.reason).toBe(reason)
  })

  it('leaves ancestors and siblings running', () => {
    const root = createCancellationScope()
    const left = createCancellationScope({ parent: root })
    const right = createCancellationScope({ parent: root })
    const leaf = createCancellationScope({ parent: left })
    left.cancel('left')
    expect(leaf.signal.reason).toBe('left')
    expect(root.signal.aborted).toBe(false)
    expect(right.signal.aborted).toBe(false)
    root.cancel('root')
    expect(left.signal.reason).toBe('left')
    expect(right.signal.reason).toBe('root')
  })

  it('keeps the first reason when a leaf listener cancels an ancestor during propagation', () => {
    const root = createCancellationScope()
    const child = createCancellationScope({ parent: root })
    const grandchild = createCancellationScope({ parent: child })
    grandchild.signal.addEventListener('abort', () => root.cancel('root'))
    child.cancel('first')
    expect(root.signal.reason).toBe('root')
    expect(child.signal.reason).toBe('first')
    expect(child.cancellation?.reason).toBe('first')
  })

  it('keeps the first reason when a listener cancels a descendant during propagation', () => {
    const root = createCancellationScope()
    const child = createCancellationScope({ parent: root })
    const grandchild = createCancellationScope({ parent: child })
    root.signal.addEventListener('abort', () => {
      expect(grandchild.signal.aborted).toBe(true)
      grandchild.cancel('competing')
      child.cancel('competing')
    })
    root.cancel('first')
    expect(child.signal.reason).toBe('first')
    expect(grandchild.signal.reason).toBe('first')
  })
})

it('rejects a parent from elsewhere', () => {
  const { signal, cancellation, deadline } = createCancellationScope()
  const copy = {
    signal,
    cancellation,
    deadline,
    cancel() {},
    dispose() {},
    [Symbol.dispose]() {},
  }
  const create = () => createCancellationScope({ parent: copy })
  expect(create).toThrow(TypeError)
  expect(create).toThrow('Expected a parent created by createCancellationScope()')
})

describe('disposal', () => {
  it('cancels an active scope with a stable code, once', () => {
    const scope = createCancellationScope()
    let events = 0
    scope.signal.addEventListener('abort', () => {
      events++
    })
    scope.dispose()
    const reason: unknown = scope.signal.reason
    expect(reason).toBeInstanceOf(ScopeDisposedError)
    expect(reason).toMatchObject({ name: 'ScopeDisposedError', code: 'ERR_SCOPE_DISPOSED' })
    scope.dispose()
    scope.cancel('later')
    expect(scope.signal.reason).toBe(reason)
    expect(events).toBe(1)
  })

  it('preserves an earlier reason', () => {
    const scope = createCancellationScope()
    scope.cancel(false)
    scope.dispose()
    expect(scope.signal.reason).toBe(false)
  })

  it('disposes attached descendants but not the parent', () => {
    const root = createCancellationScope()
    const child = createCancellationScope({ parent: root })
    const grandchild = createCancellationScope({ parent: child })
    child.dispose()
    expect(grandchild.signal.reason).toBeInstanceOf(ScopeDisposedError)
    expect(() => createCancellationScope({ parent: grandchild })).toThrow(ScopeDisposedError)
    expect(root.signal.aborted).toBe(false)
    expect(createCancellationScope({ parent: root }).signal.aborted).toBe(false)
  })

  it('disposes a descendant that was already cancelled', () => {
    const root = createCancellationScope()
    const child = createCancellationScope({ parent: root })
    child.cancel('child')
    expect(createCancellationScope({ parent: child }).signal.reason).toBe('child')
    root.dispose()
    expect(child.signal.reason).toBe('child')
    expect(() => createCancellationScope({ parent: child })).toThrow(ScopeDisposedError)
  })

  it('rejects a disposed parent even if it was cancelled first', () => {
    const parent = createCancellationScope()
    parent.cancel('stop')
    parent.dispose()
    expect(() => createCancellationScope({ parent, signal: AbortSignal.abort() })).toThrow(
      ScopeDisposedError,
    )
  })

  it('prevents use from listeners notified by the disposal itself', () => {
    const scope = createCancellationScope()
    let events = 0
    scope.signal.addEventListener('abort', () => {
      events++
      expect(() => createCancellationScope({ parent: scope })).toThrow(ScopeDisposedError)
    })
    scope.dispose()
    expect(events).toBe(1)
  })

  it.each([
    ['disposing it again', (root: CancellationScope) => root.dispose()],
    [
      'trying to add a child to it',
      (root: CancellationScope) =>
        expect(() => createCancellationScope({ parent: root })).toThrow(ScopeDisposedError),
    ],
  ])('still notifies descendants before the root when a listener is %s', (_name, act) => {
    const root = createCancellationScope()
    const { signal } = root
    const child = createCancellationScope({ parent: root })
    const observed: boolean[] = []
    child.signal.addEventListener('abort', () => {
      act(root)
      observed.push(signal.aborted)
    })
    root.dispose()
    expect(observed).toEqual([false])
    expect(signal.aborted).toBe(true)
  })

  it('ignores inputs that abort after disposal', () => {
    const external = new AbortController()
    const parent = createCancellationScope()
    const scope = createCancellationScope({ parent, signal: external.signal })
    let events = 0
    scope.signal.addEventListener('abort', () => {
      events++
    })
    scope.dispose()
    external.abort('late')
    parent.cancel('late')
    expect(scope.signal.reason).toBeInstanceOf(ScopeDisposedError)
    expect(events).toBe(1)
  })

  it('disposes through Symbol.dispose', () => {
    const scope = createCancellationScope()
    scope[Symbol.dispose]()
    expect(scope.signal.reason).toBeInstanceOf(ScopeDisposedError)
    expect(() => createCancellationScope({ parent: scope })).toThrow(ScopeDisposedError)
  })

  it('disposes at the end of a using block', () => {
    let signal: AbortSignal
    {
      using scope = createCancellationScope()
      signal = scope.signal
      expect(signal.aborted).toBe(false)
    }
    expect(signal.reason).toBeInstanceOf(ScopeDisposedError)
  })
})
