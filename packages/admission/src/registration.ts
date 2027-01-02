import type { DisposalHook } from '@resiliencejs/sync/internal'

const issuer = Symbol()
let createRegistration: (leave: () => void) => Registration

/** `leave` runs once, when the registration is released. */
export function register(leave: () => void): Registration {
  return createRegistration(leave)
}

// The static block installs the disposal hook even for consumers without its declarations.
/* oxlint-disable typescript/no-unsafe-declaration-merging */
export interface Registration extends DisposalHook {}
/**
 * One participant of a `DrainController`, which counts it until it releases this. Declared with
 * `using`, it is released at the end of the block.
 */
export class Registration {
  /* oxlint-enable typescript/no-unsafe-declaration-merging */
  #leave: (() => void) | undefined

  private constructor(key: symbol, leave: () => void) {
    if (key !== issuer) throw new TypeError('Only a drain controller can issue a registration')
    this.#leave = leave
  }

  static {
    createRegistration = (leave): Registration => new Registration(issuer, leave)
    this.prototype[Symbol.dispose] = function dispose(this: Registration): void {
      this.release()
    }
  }

  get released(): boolean {
    return this.#leave === undefined
  }

  /**
   * Ends the participation. Call it after all work and cleanup, because the last release completes
   * a drain. Returns false, and changes nothing, if it was released before.
   */
  release(): boolean {
    const leave = this.#leave
    if (leave === undefined) return false
    this.#leave = undefined
    leave()
    return true
  }
}

/**
 * `draining` means that the controller can still be resumed, even if the drain has finished, while
 * `closed` is permanent.
 */
export type RegisterResult =
  | { readonly kind: 'registered'; readonly registration: Registration }
  | { readonly kind: 'draining' }
  | { readonly kind: 'closed' }

export const DRAINING: RegisterResult = Object.freeze({ kind: 'draining' })
export const CLOSED: RegisterResult = Object.freeze({ kind: 'closed' })
