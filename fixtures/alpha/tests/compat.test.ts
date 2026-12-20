import { describe, expect, it } from 'vitest'
import {
  createResource,
  monotonicNow,
  probeSignalComposition,
  probeTemporal,
  runtimeCapabilities,
  schedule,
  sleep,
} from '../src/compat.js'

describe('compatibility probe', () => {
  it('composes native signals and preserves the first reason', () => {
    expect(probeSignalComposition()).toEqual({
      aborted: true,
      events: 1,
      falsyReasonPreserved: true,
      firstReason: 'first',
      idleAborted: false,
      preAbortedReason: 'pre-first',
    })
  })

  it('reads monotonic time and schedules cancellable timers', async () => {
    const before = monotonicNow()
    const events: string[] = []
    schedule(0, () => events.push('zero'))
    const cancel = schedule(0, () => events.push('cancelled'))
    cancel()
    schedule(5, () => events.push('five'))
    await sleep(15)

    expect(events).toEqual(['zero', 'five'])
    expect(monotonicNow()).toBeGreaterThanOrEqual(before)
  })

  it('settles sleeps once and handles cancellation before starting', async () => {
    const controller = new AbortController()
    const pending = sleep(50, controller.signal)
    controller.abort('stop')
    await expect(pending).resolves.toBe('cancelled')

    const preAborted = new AbortController()
    preAborted.abort('already')
    await expect(sleep(50, preAborted.signal)).resolves.toBe('cancelled')
    await expect(sleep(0)).resolves.toBe('completed')
  })

  it('exposes a disposable hook', () => {
    const events: string[] = []
    const resource = createResource(events, 'hook')
    resource[Symbol.dispose]()
    expect(events).toEqual(['hook'])
  })

  it('reports supported capabilities and conditional Temporal conversions', () => {
    const capabilities = runtimeCapabilities()
    expect(capabilities).toEqual({
      abortSignalAny: true,
      disposableStack: true,
      disposalHook: true,
      monotonicPerformance: true,
      temporal: capabilities.temporal,
      timers: true,
    })

    if (capabilities.temporal) {
      expect(probeTemporal()).toEqual({
        available: true,
        duration: 'PT1H30M',
        instantEpochNanoseconds: '5400000000000',
      })
    } else {
      expect(probeTemporal()).toEqual({ available: false })
    }
  })
})
