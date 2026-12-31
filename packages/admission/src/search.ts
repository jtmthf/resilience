import type { WaitOptions } from '@resiliencejs/sync'
import { interruptionOf } from '@resiliencejs/sync/internal'

export type Interruption = NonNullable<ReturnType<typeof interruptionOf>>

/**
 * One call that looks for a peer. It has no subscriptions yet, but still ends
 * for whichever comes first, an interruption or closure, as a wait does.
 */
export class Search<W> {
  /** Exchanges a value with the peer. */
  readonly exchange: (peer: W) => void
  /** Set for callers that can leave before the call ends. */
  caller: { readonly left: unknown } | undefined = undefined
  /** The search during which this one started, from a clock. */
  outer: Pick<Search<never>, 'close' | 'outer'> | undefined = undefined
  readonly #options: WaitOptions | undefined
  #end: Interruption | 'closed' | undefined

  constructor(exchange: (peer: W) => void, options: WaitOptions | undefined) {
    this.exchange = exchange
    this.#options = options
  }

  /** What interrupted the call, unless the queue closed first. */
  get interruption(): Interruption | undefined {
    return this.#end === 'closed' ? undefined : this.#end
  }

  /** Applies an interruption that has yet to be noticed, and returns whether the call is over. */
  catchUp(): boolean {
    if (this.#end === undefined) this.#endWith(this.#read())
    return this.#end !== undefined || this.caller?.left !== undefined
  }

  close(): void {
    this.catchUp()
    this.#endWith('closed')
  }

  /** Only the first end counts. Reading an interruption can run listeners that close the queue. */
  #endWith(end: Interruption | 'closed' | undefined): void {
    this.#end ??= end
  }

  #read(): Interruption | undefined {
    try {
      return interruptionOf(this.#options)
    } catch (error) {
      // The clock behind the scope's deadline failed.
      return { reason: error }
    }
  }
}
