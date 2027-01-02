/**
 * Work that a component does during a shutdown. Return a promise unless it is done when the
 * function returns, and let that settle only once nothing of the component is running any more.
 */
export type ShutdownWork = () => void | PromiseLike<unknown>

/** What a component does to stop. A function is the same as an object with just `stop`. */
export type ShutdownComponent =
  | ShutdownWork
  | {
      /** Refuses new work, finishes what is left and releases what the component owns. */
      readonly stop: ShutdownWork
      /** Asks what is left to end early. Called once if `stop` has not finished within the grace period. */
      readonly cancel?: ShutdownWork | undefined
    }

/** Components that can stop at the same time, by name. Undefined ones are left out. */
export type ShutdownStage<Name extends string = string> = {
  readonly [Component in Name]?: ShutdownComponent | undefined
}

/** One component and how far it has come. */
export class Participant<Name extends string> {
  readonly name: Name
  readonly #component: Exclude<ShutdownComponent, ShutdownWork>
  progress: 'waiting' | 'stopping' | 'stopped' = 'waiting'
  /** Calls that have yet to end. A cancellation can use the same resources as what it cancels. */
  calls = 0
  /** Whether it was asked to cancel, which happens once. */
  cancelled = false

  /** @throws {TypeError} if the component cannot be stopped. */
  constructor(name: Name, component: ShutdownComponent) {
    this.name = name
    this.#component = typeof component === 'function' ? { stop: component } : component
    const { stop, cancel } = this.#component
    if (typeof stop !== 'function') {
      throw new TypeError(`Expected ${name} to be a function or to have a stop function`)
    }
    if (cancel !== undefined && typeof cancel !== 'function') {
      throw new TypeError(`Expected cancel of ${name} to be a function`)
    }
  }

  call(work: 'stop' | 'cancel'): void | PromiseLike<unknown> {
    return this.#component[work]?.()
  }
}

/**
 * The stages that have components.
 *
 * @throws {TypeError} if the stages are invalid or two components share a name.
 */
export function participantsOf<Name extends string>(
  stages: readonly ShutdownStage<Name>[],
): Participant<Name>[][] {
  // Narrowing the parameter itself would lose its type.
  const input: unknown = stages
  if (!Array.isArray(input)) throw new TypeError('Expected stages to be an array')
  const names = new Set<string>()
  return stages
    .map((stage) => {
      const given: unknown = stage
      // A function or a list has no names, so its components would go unnoticed.
      if (typeof given !== 'object' || given === null || Array.isArray(given)) {
        throw new TypeError('Expected a stage to be an object with a name for each component')
      }
      const participants: Participant<Name>[] = []
      for (const name in stage) {
        const component = stage[name]
        if (component === undefined) continue
        if (names.has(name)) throw new TypeError(`Two components are named ${name}`)
        names.add(name)
        participants.push(new Participant(name, component))
      }
      return participants
    })
    .filter((participants) => participants.length > 0)
}
