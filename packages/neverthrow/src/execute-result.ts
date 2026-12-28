import {
  compose,
  operation,
  PollingExhaustedError,
  UnsafeRepetitionError,
  type AttemptContext,
  type ExecutionOptions,
  type Operation,
  type Pipeline,
  type Outcome,
} from '@resiliencejs/core'
import { err, ok, type Result } from 'neverthrow'
import { ExhaustedError, TimedOutError, UnsafeToRepeatError } from './errors.js'
import { OperationRecord, type ReceivedErr } from './record.js'
import { ResultError } from './result-error.js'
import type {
  Accepted,
  Declaration,
  ExecutedResult,
  ExecuteResultOptions,
  ResultWork,
  Returned,
  Runnable,
} from './types.js'

interface Options extends ExecutionOptions {
  readonly pipeline: Runnable
  readonly retryable: (error: never) => boolean
}

/**
 * Runs work that returns a `Result` through a policy or pipeline and returns a `Result`.
 *
 * Policies receive the value inside an `ok`. An `err` reaches them as a failure with a
 * {@link ResultError}, so they treat it as they would a thrown error. If a policy ends the
 * operation, the result is an `err` with an {@link ExhaustedError}, {@link UnsafeToRepeatError}
 * or {@link TimedOutError}. Any other final `err` is returned as the work returned it.
 *
 * Rejects with the original reason or error after cancellation, or when the work or a policy
 * throws. Takes the other options of `execute` in core, with the same semantics requirement.
 */
export function executeResult<R extends Returned, P extends Runnable>(
  work: Operation<R> & Accepted<P, R>,
  options: ExecuteResultOptions<R, P>,
): Promise<ExecutedResult<R, P>>
export function executeResult<R extends Returned, P extends Runnable>(
  work: (ResultWork<R> | Operation<R>) & Accepted<P, R>,
  options: ExecuteResultOptions<R, P> & Declaration<P>,
): Promise<ExecutedResult<R, P>>
export async function executeResult(
  work: ResultWork | Operation<Returned>,
  { pipeline, retryable, ...options }: Options,
): Promise<Result<unknown, unknown>> {
  // The public signatures derive this result from the pipeline and the work, neither of which
  // the kernel knows. An ok holds what the pipeline returned, and an err holds what the work
  // returned or one of the three errors.
  if (typeof retryable !== 'function') throw new TypeError('Expected retryable to be a function')
  const record = new OperationRecord()
  const unwrap =
    (run: ResultWork) =>
    async (context: AttemptContext): Promise<unknown> => {
      const result = await settle(run, { context, record })
      if (result.isOk()) return result.value
      // Nobody receives what an abandoned attempt returns, so its err says nothing.
      if (isAbandoned(context)) throw new ResultError(result.error)
      throw record.received(context.attempt.id, { result, isRetryable: ask(result.error) })
    }
  const ask = (error: unknown): boolean => {
    try {
      return Boolean(Reflect.apply(retryable, undefined, [error]))
    } catch (bug) {
      // Cancelling keeps every policy from retrying or replacing this.
      handle.cancel(bug)
      throw bug
    }
  }
  // The work's result is awaited before anything is asked, so the handle exists by then.
  const handle = toPipeline(pipeline).start(
    typeof work === 'function' ? unwrap(work) : operation(unwrap(work.work), work.semantics),
    {
      ...options,
      classifiers: [record.classify, ...(options.classifiers ?? [])],
      observers: [record, ...(options.observers ?? [])],
    },
  )
  return conclude(await handle.outcome, record)
}

async function settle(
  run: ResultWork,
  { context, record }: { readonly context: AttemptContext; readonly record: OperationRecord },
): Promise<Result<unknown, unknown>> {
  try {
    return await run(context)
  } catch (error) {
    record.threw(context.attempt.id)
    throw error
  }
}

/** Reads the deadline too, because it can pass before its timer fires. */
function isAbandoned(context: AttemptContext): boolean {
  // Without the DOM types, the signal has no declared members.
  const signal: { readonly aborted: boolean } = context.signal
  return signal.aborted || context.deadline.hasExpired
}

/** Turns how the operation ended into a result, or throws what is not a result of the work. */
function conclude(outcome: Outcome<unknown>, record: OperationRecord): Result<unknown, unknown> {
  if (outcome.kind === 'success') return ok(outcome.value)
  const { error } = outcome
  const lastErr = record.lastErr && { error: record.lastErr.result.error }
  if (outcome.kind === 'timeout') return err(new TimedOutError({ lastErr, cause: error }))
  if (outcome.kind === 'rejected' && UnsafeRepetitionError.is(error))
    return err(new UnsafeToRepeatError({ reason: error.reason, lastErr, cause: error }))
  const received = record.errOf(error)
  if (received) return concludeErr(received)
  if (record.isReplacement(outcome) || isExhaustedPoll(outcome))
    return err(new ExhaustedError({ lastErr, cause: error }))
  throw error
}

function concludeErr({ result, decision }: ReceivedErr): Result<unknown, unknown> {
  if (decision === undefined) return result
  const lastErr = { error: result.error }
  return decision.kind === 'exhausted'
    ? err(new ExhaustedError({ lastErr }))
    : err(new UnsafeToRepeatError({ reason: decision.reason, lastErr }))
}

/** A fallback can also fail with the error of a poll, but one from another operation. */
function isExhaustedPoll(outcome: Outcome<unknown>): boolean {
  return (
    outcome.kind === 'failure' &&
    outcome.failureSource === 'policy' &&
    outcome.policy?.name === 'poll' &&
    PollingExhaustedError.is(outcome.error)
  )
}

function toPipeline(runnable: Runnable): Pipeline<unknown>
function toPipeline(runnable: Runnable): unknown {
  // Every composed pipeline has the same methods. The types that tell them apart only check
  // the work and its semantics, which the signature of executeResult has done already.
  return compose(runnable)
}
