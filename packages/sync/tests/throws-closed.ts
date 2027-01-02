import { ClosedError } from '../src/index.js'

/**
 * Whether a call throws `ClosedError`. Properties that probe a closed primitive after every step use this
 * because `toThrow` reads the stack of each error, which takes Deno most of a minute.
 */
export function throwsClosed(call: () => unknown): boolean {
  try {
    call()
  } catch (error) {
    if (error instanceof ClosedError) return true
    throw error
  }
  return false
}
