import type { DrainController, Registration } from '../src/index.js'

/** Registers a participant that the controller must accept. */
export function join(controller: DrainController): Registration {
  const result = controller.tryRegister()
  if (result.kind !== 'registered') throw new Error(`Expected a registration, not ${result.kind}`)
  return result.registration
}
