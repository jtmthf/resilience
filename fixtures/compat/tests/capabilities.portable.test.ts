import {
  createResource,
  probeSignalComposition,
  probeTemporal,
  runtimeCapabilities,
} from '@fixture/alpha/compat'
import { expect, it } from '@fixture/test-runner'

// Node.js 24 predates Temporal. Every other supported host implements it.
function expectsTemporal(): boolean {
  if ('Bun' in globalThis || 'Deno' in globalThis || typeof window !== 'undefined') {
    return true
  }
  const userAgent = (globalThis as { readonly navigator?: { readonly userAgent?: string } })
    .navigator?.userAgent
  // Workerd exposes a Node.js compatibility process shim, so identify Node.js by its user agent.
  const major = /^Node\.js\/(\d+)/.exec(userAgent ?? '')?.[1]
  return major === undefined || Number.parseInt(major, 10) >= 26
}

it('reports the required host capabilities and Temporal availability', () => {
  expect(runtimeCapabilities()).toEqual({
    abortSignalAny: true,
    disposableStack: true,
    disposalHook: true,
    monotonicPerformance: true,
    temporal: expectsTemporal(),
    timers: true,
  })
})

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

it('disposes resources through the hook and through using in normal and throwing scopes', () => {
  const events: string[] = []
  const resource = createResource(events, 'hook')
  resource[Symbol.dispose]()
  resource.dispose()
  expect(events).toEqual(['hook'])
  expect(resource.disposed).toBe(true)

  const normal: string[] = []
  {
    using scoped = createResource(normal, 'using')
    normal.push(scoped.disposed ? 'disposed' : 'body')
  }
  expect(normal).toEqual(['body', 'using'])

  const failure: string[] = []
  try {
    {
      using scoped = createResource(failure, 'error')
      failure.push(scoped.disposed ? 'disposed' : 'throwing')
      throw new Error('expected')
    }
  } catch (error) {
    failure.push(error instanceof Error ? error.message : String(error))
  }
  expect(failure).toEqual(['throwing', 'error', 'expected'])
})

it('provides Promise.withResolvers', async () => {
  const deferred = Promise.withResolvers<string>()
  deferred.resolve('ready')
  await expect(deferred.promise).resolves.toBe('ready')
})

it('converts Temporal values when available and rejects them when absent', () => {
  if (runtimeCapabilities().temporal) {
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
