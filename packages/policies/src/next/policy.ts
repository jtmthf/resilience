import type { NativeSignal } from './host-types.js'
import { Call, type WorkContext } from './call.js'
import { InterruptibleRun } from './interruptible-run.js'
import { enterWork, guarded, type Enter, type Layer } from './run.js'
import { Scope } from './scope.js'
import { startedCall, type StartedCall } from './started-call.js'

export interface WrapOptions {
  /** False runs the work only once for each call, whatever the policy says. */
  readonly retry?: false | undefined
}

export interface RunOptions extends WrapOptions {
  /** Cancels the call when it aborts. The caller then gets the reason of the signal. */
  readonly signal?: NativeSignal | undefined
}

/** Work that a policy protects each time it is called. */
export interface WrappedFunction<Inputs extends unknown[], T> {
  (...inputs: Inputs): Promise<T>
  /** Starts a call that can be cancelled, and that tells when the work has really stopped. */
  readonly start: (...inputs: Inputs) => StartedCall<T>
}

/** One piece, or several in a list. It can protect any work, and concurrent calls can share it. */
export class Policy {
  readonly #layer: Layer
  readonly #enter: Enter

  constructor(layer: Layer) {
    this.#layer = (next): Enter => guarded(layer(next))
    this.#enter = this.#layer(enterWork)
  }

  static compose(pieces: readonly Policy[]): Policy {
    for (const piece of pieces) {
      if (!(piece instanceof Policy)) {
        throw new TypeError('Expected policies, such as timeout(), from this copy of the package')
      }
    }
    return new Policy((next) => pieces.reduceRight((inner, piece) => piece.#layer(inner), next))
  }

  /** Runs the work now. An error that it throws reaches the caller unchanged, unless a piece replaces it. */
  run<Result>(
    work: (context: WorkContext) => Result,
    { signal, retry }: RunOptions = {},
  ): Promise<Awaited<Result>> {
    const scope = new Scope(new Call((context) => Promise.resolve(work(context)), retry === false))
    if (signal === undefined) return this.#enter(scope).result
    const cancellable = scope.branch()
    cancellable.follow(signal)
    return new InterruptibleRun(this.#enter, cancellable).result
  }

  /** Returns a function that runs the work each time it is called, with the inputs it is given. */
  wrap<Inputs extends unknown[], Result>(
    work: (context: WorkContext, ...inputs: Inputs) => Result,
    { retry }: WrapOptions = {},
  ): WrappedFunction<Inputs, Awaited<Result>> {
    const scopeOf = (inputs: Inputs): Scope<Awaited<Result>> =>
      new Scope(new Call((context) => Promise.resolve(work(context, ...inputs)), retry === false))
    return Object.assign(
      (...inputs: Inputs): Promise<Awaited<Result>> => this.#enter(scopeOf(inputs)).result,
      {
        start: (...inputs: Inputs): StartedCall<Awaited<Result>> =>
          startedCall(new InterruptibleRun(this.#enter, scopeOf(inputs).branch())),
      },
    )
  }
}

/**
 * Combines pieces and other policies into one list, outermost first. Each piece covers everything
 * after it, so `policy(timeout('30s'), custom(...), timeout('10s'))` limits both the total time and
 * each time that the custom step runs what follows it.
 */
export function policy(...pieces: readonly Policy[]): Policy {
  return Policy.compose(pieces)
}
