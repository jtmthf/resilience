// ES-only consumers can compose the public packages without host ambient types.
import {
  classifyOutcome,
  compose,
  definePolicy,
  defineTransform,
  execute,
  rejected,
  RejectionError,
  start,
  success,
  type Classification,
  type ClassifiedOutcome,
  type ExecutionHandle,
} from '@resilience/execution'
import { createRecordingObserver } from '@resilience/execution/testing'
import { joinTokens } from '@fixture/alpha'
import { summarizeTokens } from '@fixture/beta'
import { createCancellationScope, withCancellationScope } from '@resilience/cancellation'
import {
  fixed,
  fullJitter,
  linear,
  systemRandom,
  type RandomSource,
  type Schedule,
} from '@resilience/schedule'
import { createScriptedRandom, createSeededRandom } from '@resilience/schedule/testing'
import { Deadline, Duration, WallClockInstant, type Clock } from '@resilience/time'
import { createVirtualClock, ExecutionLimitError } from '@resilience/time/testing'

export const attemptNumber: Promise<number> = execute(({ attempt }) => attempt.number)
export const executed: Promise<ClassifiedOutcome<string>> = compose().executeOutcome(() =>
  Promise.resolve('ok'),
)
export const rejectedClassification: Promise<Classification> = execute((context) => context).then(
  (context) =>
    classifyOutcome({
      outcome: rejected(new RejectionError('refused')),
      context,
      invoked: false,
    }),
)
// @ts-expect-error execution unwraps the promise and preserves the result type
export const wrongResult: Promise<number> = compose().execute(() => Promise.resolve('ok'))

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
const user = () => Promise.resolve({ name: 'Ada' })
type User = { name: string }
const passThrough = definePolicy({ name: 'pass through', wrap: (_context, next) => next() })
const nullable = defineTransform<User, User | null>({
  name: 'nullable',
  async wrap(_context, next) {
    const outcome = await next()
    return outcome.kind === 'failure' ? success(null) : outcome
  },
})
const nameLength = defineTransform<User, number>({
  name: 'name length',
  async wrap(_context, next) {
    const outcome = await next()
    return outcome.kind === 'success' ? success(outcome.value.name.length) : outcome
  },
})
const recovering = compose(passThrough, compose(nullable, passThrough))
const handle = start(user, { observers: [createRecordingObserver()] })
const recovered = recovering.executeOutcome(user)
const preserved = compose(passThrough, compose()).execute(user)
export const inferred: true[] = [true, true, true] satisfies [
  Equal<typeof handle, ExecutionHandle<User>>,
  Equal<typeof recovered, Promise<ClassifiedOutcome<User | null>>>,
  Equal<typeof preserved, Promise<User>>,
]
// @ts-expect-error the innermost transform requires a user
void recovering.execute(() => 42)
// @ts-expect-error a nullable user cannot feed a transform that requires one
compose(nameLength, compose(nullable))
// @ts-expect-error resources need the optional disposable declarations
void execute((context) => context.use({ close() {} }))

export const tokens: string = summarizeTokens([joinTokens(['hello'])])
export const sources: RandomSource[] = [
  systemRandom,
  createSeededRandom(1),
  createScriptedRandom([0]),
]
const budget = Duration.hours(1).add(Duration.minutes(30))
const time = createVirtualClock()
export const clock: Clock = time
const initial = Duration.seconds(1)
linear({ initial, increment: initial, maximum: budget }).driver({ time }).next('retry')
fullJitter().vary({ delay: initial, random: createSeededRandom(1) })
new ExecutionLimitError({ instant: time.monotonicNow(), executed: 1, pending: 1 })
const deadline = Deadline.after(budget, clock)
const parent = createCancellationScope({ deadline, time })
export const result: Promise<number> = withCancellationScope(() => 1, { parent })
const schedule = fixed(Duration.seconds(1))
  .while<string>(({ input }) => input.length > 0)
  .resetWhen(({ input }) => input === 'success')
  .resetAfter(budget)
  .intersect(fixed(Duration.seconds(2)))
  .limit(3)
  .limitElapsed(budget) satisfies Schedule<string>
schedule.driver({ time }).next('retry')
// @ts-expect-error the composed driver still requires string input
schedule.driver({ time }).next(42)
// @ts-expect-error a delay transformation must return a Duration
schedule.mapDelay((delay) => delay.nanoseconds)
time.advanceBy(budget)
parent.dispose()

// @ts-expect-error Temporal declarations are absent in an ES-only program
budget.toTemporal()
// @ts-expect-error Temporal declarations are absent in an ES-only program
WallClockInstant.fromTemporal({})
// @ts-expect-error only explicitly exported subpaths are accessible
export type PrivateModule = typeof import('@resilience/time/dist/index.js')
