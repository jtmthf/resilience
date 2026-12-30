import { Deadline, type Duration, type MonotonicInstant } from '@resiliencejs/time'
import type { ClassifiedOutcome } from './classification.js'
import type { ExecutionRuntime, PolicyContext } from './context.js'
import type { Outcome } from './outcome.js'
import type {
  Continuation,
  ContinuationOverrides,
  Policy,
  RequiresSemantics,
  SuppliesValue,
} from './policy.js'

/** One invocation of a {@link Reaction}. Its properties are created when they are first read. */
export interface ReactionCall<T = unknown> {
  readonly context: PolicyContext
  readonly runtime: ExecutionRuntime
  /** Reads the time at which this policy was entered. Call it before anything else happens. */
  readonly enteredAt: () => MonotonicInstant
  /** The calls that the kernel made through `repeat`, if it handed over part way. */
  readonly repetition: Repetition | undefined
  /** Continues again. The call that every reaction starts with has already been made. */
  readonly next: Continuation<T>
}

/** The calls that one invocation of a policy has made, and the pace at which it makes more. */
export interface Repetition {
  /** Calls made so far, including the first. */
  readonly calls: number
  /**
   * The delay before another call, or undefined if there should be none. Once it stops or
   * throws, it does the same every time.
   */
  next(outcome: ClassifiedOutcome<unknown>): Duration | undefined
  /** Counts the next call and returns the wait before it, or undefined if it can follow at once. */
  advance(delay: Duration, signal?: PolicyContext['signal']): Promise<void> | undefined
}

interface Visibility {
  /**
   * Whether no application code can see this policy's context or the outcomes it receives.
   * The kernel can then skip recording details that nothing could read.
   */
  readonly isPrivate?: boolean | undefined
}

/** A first call that the kernel can make without creating the operation. */
interface LimitedCall {
  /** Limits the first call to this long after the policy is entered. */
  readonly budget?: Duration | undefined
  readonly begin?: undefined
}

interface CustomCall {
  readonly budget?: undefined
  /** Changes what the first call receives, which can include a deadline. */
  readonly begin: (call: ReactionCall) => ContinuationOverrides
}

type FirstCall = Visibility & (LimitedCall | CustomCall)

/** A reaction that passes the result of its first call on. */
interface PassiveResponse {
  readonly answer?: undefined
  readonly repeat?: undefined
  readonly respond?: undefined
}

interface ActiveResponse<Added> {
  /**
   * Decides from the outcome alone, without side effects, and returns undefined to leave the
   * decision to `respond`. It must agree with `respond` and can be called more than once.
   * Passing on the outcome itself means that `respond` would do so without reporting any event.
   * The kernel ignores any other answer while something observes the operation, and passes the
   * outcome on instead if this policy was interrupted.
   */
  readonly answer?:
    | (<T>(outcome: ClassifiedOutcome<T>) => Outcome<T | Added> | undefined)
    | undefined
  /**
   * Lets the kernel make further calls itself after a failure of the work that `answer` left
   * undecided, for as long as the repetition gives a delay and the operation can safely run
   * again. It must agree with `respond`, which can take over at any point.
   */
  readonly repeat?: ((runtime: ExecutionRuntime) => Repetition) | undefined
  /** Turns the result of the first call into this policy's outcome. */
  readonly respond: <T>(
    outcome: ClassifiedOutcome<T>,
    call: ReactionCall<T>,
  ) => Outcome<T | Added> | Promise<Outcome<T | Added>>
}

/**
 * A policy that enters its continuation exactly once before it decides anything. The kernel
 * can then run that call without waiting for a promise from the policy.
 */
export type Reaction<Added = never> = FirstCall & (PassiveResponse | ActiveResponse<Added>)

/**
 * What a policy makes of an outcome without acting, or undefined if it has to respond. A
 * reaction that never responds passes the outcome on. Any other outcome must be
 * attributed to the policy that answered with it.
 */
export function answerOf(
  reaction: Reaction<unknown>,
  received: ClassifiedOutcome<unknown>,
): Outcome<unknown> | undefined {
  return reaction.respond === undefined ? received : reaction.answer?.(received)
}

/** What a reaction changes about its first call, which starts any budget that it has. */
export function beginCall<T>(
  { budget, begin }: Reaction<unknown>,
  call: ReactionCall<T>,
): ContinuationOverrides | undefined {
  if (begin !== undefined) return begin(call)
  if (budget === undefined) return undefined
  return {
    deadline: Deadline.from({ start: call.enteredAt(), budget, clock: call.runtime.time }),
  }
}

type ReactionDefinition<Added> = Omit<Policy<Added>, 'transform' | 'wrap'> & Reaction<Added>

/**
 * The reaction of each policy made from one. Being kept apart from the policy, a reaction is
 * not copied along with its properties, so a copy that replaces `wrap` is run through it.
 */
const reactions = new WeakMap<object, Reaction<unknown>>()

/** The reaction that the kernel can run in place of a policy's `wrap`, if there is one. */
export function reactionOf(policy: object): Reaction<unknown> | undefined {
  return reactions.get(policy)
}

/** Gives a copy that kept the `wrap` of its original the same reaction, and returns it. */
export function withReactionOf<Copy extends object>(
  copy: Copy,
  { original }: { readonly original: object },
): Copy {
  const reaction = reactions.get(original)
  if (reaction) reactions.set(copy, reaction)
  return copy
}

/**
 * Creates an immutable policy from a {@link Reaction}, which the kernel runs without the
 * promises that `wrap` needs. A policy that supplies values of its own states their type, as
 * with `definePolicy`.
 */
export function defineReaction<Added>(
  definition: ReactionDefinition<Added> & SuppliesValue & RequiresSemantics,
): Policy<Added> & RequiresSemantics
export function defineReaction<Added>(
  definition: ReactionDefinition<Added> & SuppliesValue,
): Policy<Added>
export function defineReaction(
  definition: ReactionDefinition<never> & RequiresSemantics,
): Policy & RequiresSemantics
export function defineReaction(definition: ReactionDefinition<never>): Policy
export function defineReaction(definition: ReactionDefinition<unknown>): Policy<unknown> {
  const { name, instance, suppliesValue, requiresSemantics } = definition
  const reaction = Object.freeze(copyReaction(definition))
  // Passes on what the reaction returns without changing it, so each overload holds.
  const policy: Policy<unknown> = Object.freeze({
    name,
    suppliesValue,
    requiresSemantics,
    instance,
    async wrap<T>(context: PolicyContext, next: Continuation<T>): Promise<Outcome<unknown>> {
      const { runtime } = context
      const call: ReactionCall<T> = {
        context,
        next,
        runtime,
        enteredAt: () => runtime.time.monotonicNow(),
        repetition: undefined,
      }
      const outcome = await next(beginCall(reaction, call))
      return reaction.respond ? reaction.respond(outcome, call) : outcome
    },
  })
  reactions.set(policy, reaction)
  return policy
}

function copyReaction(definition: Reaction<unknown>): Reaction<unknown> {
  const { isPrivate, budget, begin } = definition
  const first: FirstCall =
    begin === undefined ? { isPrivate, budget, begin } : { isPrivate, budget: undefined, begin }
  if (definition.respond === undefined) return first
  const { answer, repeat, respond } = definition
  return { ...first, answer, repeat, respond }
}
