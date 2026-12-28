export type TraceValues = Readonly<Record<string, string | number | boolean>>

export interface TraceEntry {
  readonly step: number
  readonly action: string
  readonly values?: TraceValues
}

const DEFAULT_CAPACITY = 64

export class FailureTrace {
  readonly #entries: TraceEntry[] = []
  readonly #capacity: number
  #step = 0

  constructor(capacity: number = DEFAULT_CAPACITY) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) {
      throw new RangeError('Trace capacity must be a positive safe integer')
    }
    this.#capacity = capacity
  }

  get length(): number {
    return this.#step
  }

  record(action: string, values?: TraceValues): void {
    this.#step += 1
    const entry: TraceEntry =
      values === undefined ? { step: this.#step, action } : { step: this.#step, action, values }
    this.#entries.push(entry)
    if (this.#entries.length > this.#capacity) this.#entries.shift()
  }

  entries(): readonly TraceEntry[] {
    return [...this.#entries]
  }
}

export function formatTraceEntry({ step, action, values }: TraceEntry): string {
  const fields =
    values === undefined
      ? ''
      : Object.entries(values)
          .map(([key, value]) => ` ${key}=${String(value)}`)
          .join('')
  return `#${step} ${action}${fields}`
}
