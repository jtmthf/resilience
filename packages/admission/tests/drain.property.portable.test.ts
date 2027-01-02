import { array, assert, constantFrom, nat, oneof, property, record } from 'fast-check'
import { expect, it } from '@fixture/test-runner'
import { DeadlineExceededError } from '@resiliencejs/cancellation'
import { DrainController, type DrainEvent, type Registration } from '../src/index.js'
import { lateScope } from './late-clock.js'

type Change = 'register' | 'release' | 'resume' | 'close'

const keys = [0, 1, 2, 3, 4]
/** What the abort listener of an expired scope does to the controller. */
const reactions = new Map<number, Change>([
  [1, 'register'],
  [2, 'release'],
  [3, 'resume'],
  [4, 'close'],
])

const action = oneof(
  { weight: 5, arbitrary: record({ type: constantFrom('drain'), key: nat(4) }) },
  { weight: 4, arbitrary: record({ type: constantFrom('cancel', 'elapse'), key: nat(4) }) },
  {
    weight: 8,
    arbitrary: record({
      type: constantFrom<Change>('register', 'register', 'release', 'release', 'resume'),
    }),
  },
  { weight: 1, arbitrary: record({ type: constantFrom<Change>('close') }) },
)

interface Expected {
  readonly key: number
  readonly cycle: number
  outcome: string
}

/** The rules of models/drain/Drain.tla. */
class DrainRules {
  readonly waits: Expected[] = []
  readonly #interrupted = new Map<number, string>()
  readonly #overdue = new Set<number>()
  readonly #results = new Map<number, 'drained' | 'resumed'>()
  intake: 'open' | 'paused' | 'closed' = 'open'
  participants = 0
  cycle = 0
  refusals = 0

  #interrupt(key: number, outcome: string): void {
    this.#interrupted.set(key, outcome)
    for (const wait of this.waits) {
      if (wait.key === key && wait.outcome === 'pending') wait.outcome = outcome
    }
  }

  /** Enforces a deadline that has passed, as reading its scope does. */
  #enforce(key: number): void {
    if (!this.#overdue.delete(key)) return
    this.#interrupt(key, 'expired')
    const reaction = reactions.get(key)
    if (reaction !== undefined) this[reaction]()
  }

  #end(result: 'drained' | 'resumed'): void {
    const { cycle } = this
    if (this.#results.has(cycle)) return
    this.#results.set(cycle, result)
    const pending = () =>
      this.waits.filter((wait) => wait.cycle === cycle && wait.outcome === 'pending')
    for (const { key } of pending()) this.#enforce(key)
    for (const wait of pending()) wait.outcome = `${result} ${cycle}`
  }

  #begin(intake: 'paused' | 'closed'): void {
    this.intake = intake
    this.cycle++
    if (this.participants === 0) this.#end('drained')
  }

  register(): void {
    if (this.intake === 'open') this.participants++
    else this.refusals++
  }

  release(): void {
    if (this.participants === 0) return
    this.participants--
    if (this.participants === 0 && this.intake !== 'open') this.#end('drained')
  }

  resume(): void {
    if (this.intake !== 'paused') return
    this.intake = 'open'
    this.#end('resumed')
  }

  close(): void {
    if (this.intake === 'open') this.#begin('closed')
    else this.intake = 'closed'
  }

  drain(key: number): void {
    if (this.intake === 'open') this.#begin('paused')
    const { cycle } = this
    // Reading an overdue scope can resume the controller, but the wait is for the cycle it found.
    this.#enforce(key)
    const result = this.#results.get(cycle)
    const settled = result === undefined ? 'pending' : `${result} ${cycle}`
    this.waits.push({ key, cycle, outcome: this.#interrupted.get(key) ?? settled })
  }

  elapse(key: number): void {
    if (!this.#interrupted.has(key)) this.#overdue.add(key)
  }

  cancel(key: number): void {
    this.#enforce(key)
    if (!this.#interrupted.has(key)) this.#interrupt(key, 'cancel')
  }
}

it('counts participants, and tells each observer how its own cycle ended or why its wait did', async () => {
  await assert(
    property(array(action, { maxLength: 40 }), async (actions) => {
      const events: DrainEvent[] = []
      // Aborted once the cycle has ended, which must be too late for its waits.
      const late = new Map<number, AbortController>()
      const controller = new DrainController({
        onEvent: (event) => {
          events.push(event)
          const { type, cycle } = event
          if (type === 'drain.completed' || type === 'controller.resumed')
            late.get(cycle)?.abort('late')
        },
      })
      /** For a wait that starts before anyone hears that its cycle has ended. */
      const lateSignal = () => {
        const { state, participants, cycle } = controller.snapshot()
        if (state !== 'open' && participants === 0) return undefined
        const number = state === 'open' ? cycle + 1 : cycle
        const source = late.get(number) ?? new AbortController()
        late.set(number, source)
        return source.signal
      }
      const rules = new DrainRules()
      const held: Registration[] = []
      let refusals = 0
      const changes = {
        register: () => {
          const result = controller.tryRegister()
          if (result.kind === 'registered') held.push(result.registration)
          else refusals++
        },
        release: () => void held.shift()?.release(),
        resume: () => void controller.resume(),
        close: () => controller.close(),
      }
      const sources = keys.map((key) => {
        const { scope, expire } = lateScope()
        scope.signal.addEventListener('abort', () => {
          const reaction = reactions.get(key)
          if (reaction !== undefined && scope.cancellation?.source === 'deadline')
            changes[reaction]()
        })
        return { scope, expire }
      })
      const actual: Promise<string>[] = []

      for (const step of actions) {
        if ('key' in step) {
          const { type, key } = step
          const source = sources[key]
          if (source === undefined) throw new Error('Expected a source for every key')
          rules[type](key)
          if (type === 'cancel') source.scope.cancel('cancel')
          else if (type === 'elapse') source.expire()
          else {
            actual.push(
              controller.drain({ scope: source.scope, signal: lateSignal() }).then(
                ({ kind, cycle }) => `${kind} ${cycle}`,
                (reason: unknown) =>
                  reason instanceof DeadlineExceededError ? 'expired' : String(reason),
              ),
            )
          }
        } else {
          changes[step.type]()
          rules[step.type]()
        }
        const { state, participants, cycle } = controller.snapshot()
        expect([participants, cycle, refusals]).toEqual([
          rules.participants,
          rules.cycle,
          rules.refusals,
        ])
        expect(state === 'open').toBe(rules.intake === 'open')
        expect(state === 'closing' || state === 'closed').toBe(rules.intake === 'closed')
        expect(state === 'drained' || state === 'closed').toBe(
          rules.intake !== 'open' && participants === 0,
        )
        expect(participants).toBe(held.length)
      }

      // Nobody else can be left waiting once the participants have gone.
      controller.close()
      rules.close()
      while (held.length > 0) {
        changes.release()
        rules.release()
      }
      expect(await Promise.all(actual)).toEqual(rules.waits.map(({ outcome }) => outcome))
      const started = events.filter(({ type }) => type === 'drain.started')
      expect(started.map(({ cycle }) => cycle)).toEqual(started.map((_event, index) => index + 1))
      expect(events.at(-1)).toMatchObject({ state: 'closed', participants: 0 })
    }),
    { numRuns: 1_000 },
  )
})
