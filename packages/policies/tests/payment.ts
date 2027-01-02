import type { WorkContext } from '@resiliencejs/policies/next'
import type { VirtualTime } from './virtual-time.js'

interface Try {
  /** Milliseconds. With `Infinity`, the try never ends. */
  readonly takes: number
  readonly fails?: boolean
}

interface Payment {
  readonly starts: readonly number[]
  readonly signals: readonly AbortSignal[]
  readonly work: (context: WorkContext) => Promise<string>
}

/** Work that ignores its signal. Each run follows the next of the tries, and later ones succeed at once. */
export function payment(time: VirtualTime, tries: readonly Try[]): Payment {
  const starts: number[] = []
  const signals: AbortSignal[] = []
  const work = async ({ signal }: WorkContext): Promise<string> => {
    signals.push(signal)
    const number = starts.push(time.now())
    const { takes, fails = false } = tries[number - 1] ?? { takes: 0 }
    if (takes === Infinity) await new Promise<never>(() => {})
    if (takes > 0) await time.sleep(takes, undefined)
    if (fails) throw new Error(`declined ${number}`)
    return `paid by ${number}`
  }
  return { starts, signals, work }
}
