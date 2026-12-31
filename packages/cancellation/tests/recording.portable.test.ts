import { Deadline, Duration } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'
import { describe, expect, it } from '@fixture/test-runner'
import { createCancellationScope } from '../src/index.js'

/** A clock that runs `onRead` once, at the first read after it is set. */
function meddlingTime() {
  const clock = createVirtualClock()
  let pending: (() => unknown) | undefined
  return {
    onNextRead: (action: () => unknown) => {
      pending = action
    },
    time: {
      monotonicNow() {
        const action = pending
        pending = undefined
        action?.()
        return clock.monotonicNow()
      },
      schedule: () => ({ cancel() {} }),
    },
  }
}

describe('a clock that uses scopes while a cancellation reaches them', () => {
  function family() {
    const { time, ...clock } = meddlingTime()
    const aborted: string[] = []
    const parent = createCancellationScope()
    const child = createCancellationScope({ parent })
    const deadline = Deadline.after(Duration.seconds(1), time)
    const grandchild = createCancellationScope({ parent: child, deadline, time })
    for (const [name, scope] of Object.entries({ parent, child, grandchild })) {
      scope.signal.addEventListener('abort', () => aborted.push(name))
    }
    return { parent, child, grandchild, aborted, ...clock }
  }

  it.each(['parent', 'child'] as const)(
    'cannot keep it from a descendant by reading the %s',
    (name) => {
      const { aborted, onNextRead, ...scopes } = family()
      onNextRead(() => scopes[name].cancellation)
      scopes.parent.cancel('stopped')
      expect(aborted).toEqual(['grandchild', 'child', 'parent'])
      expect(scopes.grandchild.cancellation).toEqual({ source: 'explicit', reason: 'stopped' })
    },
  )

  it('cannot keep it from a descendant as it cancels the timer', () => {
    const clock = createVirtualClock()
    const time = {
      monotonicNow: () => clock.monotonicNow(),
      schedule: () => ({ cancel: () => parent.cancellation }),
    }
    const deadline = Deadline.after(Duration.seconds(1), clock)
    const parent = createCancellationScope({ deadline, time })
    const { signal } = createCancellationScope({ parent })
    parent.cancel('stopped')
    expect(signal.aborted).toBe(true)
  })

  it('can cancel an ancestor meanwhile', () => {
    const { parent, child, grandchild, aborted, onNextRead } = family()
    onNextRead(() => parent.cancel('later'))
    child.cancel('first')
    expect(aborted).toEqual(['grandchild', 'child', 'parent'])
    expect(parent.cancellation?.reason).toBe('later')
    expect(grandchild.cancellation?.reason).toBe('first')
  })

  it('cannot keep disposal from a descendant by failing', () => {
    const { parent, child, aborted, onNextRead } = family()
    onNextRead(() => {
      child.dispose()
      throw new Error('clock failed')
    })
    expect(() => parent.cancel('stopped')).toThrow('clock failed')
    expect(aborted).toEqual(['grandchild', 'child'])
    parent.dispose()
    expect(aborted).toEqual(['grandchild', 'child', 'parent'])
  })

  it('cannot keep later disposal from descendants it failed for', () => {
    const { parent, aborted, onNextRead } = family()
    onNextRead(() => {
      throw new Error('clock failed')
    })
    expect(() => parent.cancel('stopped')).toThrow('clock failed')
    parent.dispose()
    expect(aborted).toEqual(['grandchild', 'child', 'parent'])
  })

  it('can cancel the parent of a scope that is being created', () => {
    const { time, onNextRead } = meddlingTime()
    const parent = createCancellationScope()
    const deadline = Deadline.after(Duration.seconds(1), time)
    onNextRead(() => parent.cancel('stopped'))
    const child = createCancellationScope({ parent, deadline, time })
    expect(child.cancellation).toEqual({ source: 'explicit', reason: 'stopped' })
    expect(child.signal.aborted).toBe(true)
  })

  it('cannot replace the deadline that a scope reached as it was created', () => {
    const clock = createVirtualClock()
    const second = Duration.seconds(1)
    const parent = createCancellationScope()
    const time = {
      monotonicNow: () => clock.monotonicNow(),
      schedule(_delay: Duration, expire: () => void) {
        clock.advanceBy(second)
        expire()
        parent.cancel('later')
        return { cancel() {} }
      },
    }
    const child = createCancellationScope({ parent, deadline: Deadline.after(second, clock), time })
    expect(child.cancellation?.source).toBe('deadline')
  })

  it.each(['cancel', 'dispose'] as const)('cannot keep %s() silent by failing', (end) => {
    const { time, onNextRead } = meddlingTime()
    const fail = () => {
      throw new Error('clock failed')
    }
    const parentDeadline = Deadline.after(Duration.seconds(2), time)
    const parent = createCancellationScope({ deadline: parentDeadline, time })
    const deadline = Deadline.after(Duration.seconds(1), time)
    const child = createCancellationScope({ parent, deadline })
    const signals = [parent.signal, child.signal]
    onNextRead(() => {
      // The clock cancels the parent, which reads it for the parent and then fails for the child.
      onNextRead(() => onNextRead(fail))
      expect(() => parent.cancel('stopped')).toThrow('clock failed')
    })
    parent[end]()
    expect(signals.map(({ aborted }) => aborted)).toEqual([true, true])
  })

  it('cannot have its own cancellation of a descendant replaced', () => {
    const { parent, grandchild, aborted, onNextRead } = family()
    onNextRead(() => grandchild.cancel('first'))
    parent.cancel('later')
    expect(aborted).toEqual(['grandchild', 'child', 'parent'])
    expect(grandchild.cancellation?.reason).toBe('first')
  })
})
