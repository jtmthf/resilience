import { describe, expect, it } from '@fixture/test-runner'
import { Deadline, Duration } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'
import { createCancellationScope } from '../src/index.js'
import { cancelLazily, whenCancelled } from '../src/internal.js'

describe('whenCancelled', () => {
  it('tells children first, before the signal aborts, without creating a reason', () => {
    const log: string[] = []
    const parent = createCancellationScope()
    const child = createCancellationScope({ parent })
    parent.signal.addEventListener('abort', () => log.push('signal'))
    expect(whenCancelled(parent, (source) => log.push(`parent ${source}`))).toBe(true)
    expect(whenCancelled(child, (source) => log.push(`child ${source}`))).toBe(true)
    parent.cancel()
    expect(log).toEqual(['child explicit', 'parent explicit', 'signal'])
  })

  it('refuses a scope that is already cancelled', () => {
    const scope = createCancellationScope()
    scope.dispose()
    expect(whenCancelled(scope, () => expect.unreachable())).toBe(false)
  })

  it('reports an enforced deadline', () => {
    const time = createVirtualClock()
    const deadline = Deadline.after(Duration.seconds(1), time)
    const scope = createCancellationScope({ deadline, time })
    const sources: string[] = []
    whenCancelled(scope, (source) => sources.push(source))
    time.advanceBy(Duration.seconds(1))
    expect(sources).toEqual(['deadline'])
  })
})

describe('cancelLazily', () => {
  it('creates one reason, when something first reads it', () => {
    let created = 0
    const parent = createCancellationScope()
    const child = createCancellationScope({ parent })
    cancelLazily(parent, () => ({ created: ++created }))
    expect(created).toBe(0)
    expect(child.cancellation?.reason).toBe(parent.signal.reason)
    expect(created).toBe(1)
    expect(child.cancellation?.source).toBe('explicit')
  })

  it('cannot replace an earlier reason', () => {
    const scope = createCancellationScope()
    scope.cancel('first')
    cancelLazily(scope, () => expect.unreachable())
    expect(scope.signal.reason).toBe('first')
  })
})
