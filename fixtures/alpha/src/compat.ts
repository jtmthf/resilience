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
  combined.addEventListener('abort', () => {
    events += 1
  })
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
  if (signal?.aborted === true) {
    return Promise.resolve('cancelled')
  }

  return new Promise((resolve) => {
    let settled = false
    let handle: ReturnType<typeof setTimeout> | undefined

    const settle = (outcome: SleepOutcome): void => {
      if (settled) {
        return
      }
      settled = true
      if (handle !== undefined) {
        clearTimeout(handle)
        handle = undefined
      }
      signal?.removeEventListener('abort', onAbort)
      resolve(outcome)
    }

    const onAbort = (): void => settle('cancelled')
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

export interface DisposableScope extends Disposable {
  readonly disposed: boolean
  dispose(): void
}

export function createResource(events: string[], name: string): DisposableScope {
  let disposed = false
  const dispose = (): void => {
    if (disposed) {
      return
    }
    disposed = true
    events.push(name)
  }

  return {
    get disposed(): boolean {
      return disposed
    },
    dispose,
    [Symbol.dispose](): void {
      dispose()
    },
  }
}

type TemporalDurationDeclaration = typeof globalThis extends {
  Temporal: { Duration: { prototype: infer Duration } }
}
  ? Duration
  : never

type TemporalInstantDeclaration = typeof globalThis extends {
  Temporal: { Instant: { prototype: infer Instant } }
}
  ? Instant
  : never

type HasTemporalDuration = [TemporalDurationDeclaration] extends [never] ? false : true
type HasTemporalInstant = [TemporalInstantDeclaration] extends [never] ? false : true

export type CompatDuration = {
  readonly nanoseconds: bigint
  add(other: CompatDuration): CompatDuration
} & (HasTemporalDuration extends true ? { toTemporal(): TemporalDurationDeclaration } : {})

export type CompatInstant = {
  readonly epochNanoseconds: bigint
} & (HasTemporalInstant extends true ? { toTemporal(): TemporalInstantDeclaration } : {})

function requireTemporal(): typeof Temporal {
  if (typeof Temporal === 'undefined') {
    throw new Error('Temporal is not available in this runtime')
  }
  return Temporal
}

function durationFromNanoseconds(nanoseconds: bigint): CompatDuration {
  return {
    nanoseconds,
    add(other: CompatDuration): CompatDuration {
      return durationFromNanoseconds(nanoseconds + other.nanoseconds)
    },
    toTemporal(): TemporalDurationDeclaration {
      const temporal = requireTemporal()
      return temporal.Duration.from({
        nanoseconds: Number(nanoseconds),
      })
    },
  }
}

export function createCompatDuration(nanoseconds: bigint): CompatDuration {
  return durationFromNanoseconds(nanoseconds)
}

export function fromTemporalDuration(value: TemporalDurationDeclaration): CompatDuration {
  const temporal = requireTemporal()
  const duration = temporal.Duration.from(value)
  return durationFromNanoseconds(BigInt(duration.total({ unit: 'nanoseconds' })))
}

function instantFromEpochNanoseconds(epochNanoseconds: bigint): CompatInstant {
  return {
    epochNanoseconds,
    toTemporal(): TemporalInstantDeclaration {
      const temporal = requireTemporal()
      return temporal.Instant.fromEpochNanoseconds(epochNanoseconds)
    },
  }
}

export function createCompatInstant(epochNanoseconds: bigint): CompatInstant {
  return instantFromEpochNanoseconds(epochNanoseconds)
}

export function fromTemporalInstant(value: TemporalInstantDeclaration): CompatInstant {
  requireTemporal()
  return instantFromEpochNanoseconds(value.epochNanoseconds)
}

export interface TemporalProbe {
  readonly available: boolean
  readonly unavailableConversionThrows: boolean
  readonly arithmeticNanoseconds?: string
  readonly duration?: string
  readonly durationRoundTrip?: boolean
  readonly instantEpochNanoseconds?: string
  readonly instantRoundTrip?: boolean
}

export function probeTemporal(): TemporalProbe {
  if (typeof Temporal === 'undefined') {
    let unavailableConversionThrows = false
    try {
      createCompatDuration(0n).toTemporal()
    } catch {
      unavailableConversionThrows = true
    }
    return { available: false, unavailableConversionThrows }
  }

  const temporal = requireTemporal()
  const duration = temporal.Duration.from({ hours: 1, minutes: 30 })
  const instant = temporal.Instant.fromEpochMilliseconds(0)
  const convertedDuration = fromTemporalDuration(duration)
  const convertedInstant = fromTemporalInstant(instant)

  return {
    available: true,
    unavailableConversionThrows: false,
    arithmeticNanoseconds: convertedDuration.add(convertedDuration).nanoseconds.toString(),
    duration: duration.toString(),
    durationRoundTrip:
      convertedDuration.toTemporal().total({ unit: 'nanoseconds' }) ===
      duration.total({ unit: 'nanoseconds' }),
    instantEpochNanoseconds: instant.epochNanoseconds.toString(),
    instantRoundTrip: convertedInstant.toTemporal().equals(instant),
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
