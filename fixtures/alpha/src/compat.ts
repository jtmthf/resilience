export interface SignalCompositionProbe {
  readonly aborted: boolean
  readonly events: number
  readonly falsyReasonPreserved: boolean
  readonly firstReason: string
  readonly idleAborted: boolean
  readonly preAbortedReason: string
}

export function probeSignalComposition(): SignalCompositionProbe {
  const first = new AbortController()
  const second = new AbortController()
  const combined = AbortSignal.any([first.signal, second.signal])
  let events = 0
  combined.addEventListener(
    'abort',
    () => {
      events += 1
    },
    { once: true },
  )
  first.abort('first')
  second.abort('second')

  const preFirst = new AbortController()
  preFirst.abort('pre-first')
  const preSecond = new AbortController()
  preSecond.abort('pre-second')
  const preCombined = AbortSignal.any([preFirst.signal, preSecond.signal])

  const falsy = new AbortController()
  const falsyCombined = AbortSignal.any([falsy.signal])
  falsy.abort(0)

  const idle = AbortSignal.any([])

  return {
    aborted: combined.aborted,
    events,
    falsyReasonPreserved: falsyCombined.reason === 0,
    firstReason: String(combined.reason),
    idleAborted: idle.aborted,
    preAbortedReason: String(preCombined.reason),
  }
}

export function monotonicNow(): number {
  return performance.now()
}

export type SleepOutcome = 'cancelled' | 'completed'

export function sleep(delayMs: number, signal?: AbortSignal): Promise<SleepOutcome> {
  if (signal?.aborted) {
    return Promise.resolve('cancelled')
  }

  return new Promise((resolve) => {
    let settled = false
    let handle: ReturnType<typeof setTimeout> | undefined
    let onAbort: (() => void) | undefined

    const settle = (outcome: SleepOutcome) => {
      if (settled) {
        return
      }
      settled = true
      if (handle !== undefined) {
        clearTimeout(handle)
        handle = undefined
      }
      if (onAbort !== undefined) {
        signal?.removeEventListener('abort', onAbort)
      }
      resolve(outcome)
    }

    onAbort = () => settle('cancelled')
    handle = setTimeout(() => settle('completed'), delayMs)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export function schedule(delayMs: number, callback: () => void): () => void {
  let cancelled = false
  const handle = setTimeout(() => {
    if (cancelled) {
      return
    }
    cancelled = true
    callback()
  }, delayMs)

  return () => {
    if (cancelled) {
      return
    }
    cancelled = true
    clearTimeout(handle)
  }
}

export function createResource(events: string[], name: string): Disposable {
  return {
    [Symbol.dispose]() {
      events.push(name)
    },
  }
}

export interface TemporalProbe {
  readonly available: boolean
  readonly duration?: string
  readonly instantEpochNanoseconds?: string
}

export function probeTemporal(): TemporalProbe {
  if (typeof Temporal === 'undefined') {
    return { available: false }
  }

  const duration = Temporal.Duration.from({ hours: 1, minutes: 30 })
  const instant = Temporal.Instant.fromEpochMilliseconds(0).add(duration)
  return {
    available: true,
    duration: duration.toString(),
    instantEpochNanoseconds: instant.epochNanoseconds.toString(),
  }
}

export interface RuntimeCapabilities {
  readonly abortSignalAny: boolean
  readonly disposableStack: boolean
  readonly disposalHook: boolean
  readonly monotonicPerformance: boolean
  readonly temporal: boolean
  readonly timers: boolean
}

export function runtimeCapabilities(): RuntimeCapabilities {
  return {
    abortSignalAny: typeof AbortSignal === 'function' && typeof AbortSignal.any === 'function',
    disposableStack: typeof DisposableStack === 'function',
    disposalHook: typeof Symbol.dispose === 'symbol',
    monotonicPerformance: typeof performance === 'object' && typeof performance.now === 'function',
    temporal: typeof Temporal !== 'undefined',
    timers: typeof setTimeout === 'function' && typeof clearTimeout === 'function',
  }
}
