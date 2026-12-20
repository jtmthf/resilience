import { describe, expect, it, vi } from 'vitest'
import {
  createCompatDuration,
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
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')
    await expect(sleep(50, preAborted.signal)).resolves.toBe('cancelled')
    expect(setTimeoutSpy).not.toHaveBeenCalled()
    setTimeoutSpy.mockRestore()

    await expect(sleep(0)).resolves.toBe('completed')
  })

  it('exposes a disposable scope whose hook delegates to dispose', () => {
    const events: string[] = []
    const resource = createResource(events, 'hook')
    resource.dispose()
    resource[Symbol.dispose]()
    expect(events).toEqual(['hook'])
    expect(resource.disposed).toBe(true)

    const scopedEvents: string[] = []
    const scoped = createResource(scopedEvents, 'using')
    scoped[Symbol.dispose]()
    scoped.dispose()
    expect(scopedEvents).toEqual(['using'])
    expect(scoped.disposed).toBe(true)
  })

  it('performs ordinary Duration arithmetic without Temporal', () => {
    expect(createCompatDuration(4n).add(createCompatDuration(6n)).nanoseconds).toBe(10n)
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
        unavailableConversionThrows: false,
        arithmeticNanoseconds: '10800000000000',
        duration: 'PT1H30M',
        durationRoundTrip: true,
        instantEpochNanoseconds: '0',
        instantRoundTrip: true,
      })
    } else {
      expect(probeTemporal()).toEqual({
        available: false,
        unavailableConversionThrows: true,
      })
    }
  })
})
