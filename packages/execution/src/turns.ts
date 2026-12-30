import { whenCancelled } from '@resiliencejs/cancellation/internal'
import type { Extent } from './extent.js'
import { applicationFailure, success, type Outcome, type WorkOutcome } from './outcome.js'
import { promised, type Settling } from './settling.js'

// What follows an interruption happens in this order, counted in microtasks. The functions here
// keep that order by how many each one takes, so change them together.
//
// 1. Work that stops at once settles its promise.
// 2. Its attempt settles, and so does the operation if that was interrupted.
// 3. The interrupted wait ends, and the policies around it act.
const TURNS_TO_END = 3

/**
 * Settles an attempt one turn after its work does. Work that finished at once also gets a turn
 * of its own, so that a caller can receive its handle first.
 */
export function followWork<Result>(
  called: Promise<unknown> | WorkOutcome,
  settle: (outcome: WorkOutcome) => Settling<Result>,
): Promise<Result> {
  if (!(called instanceof Promise)) return Promise.resolve(called).then(settle)
  try {
    return called.then(
      (value) => settle(success(value)),
      (error: unknown) => settle(applicationFailure(error)),
    )
  } catch (error) {
    // The work can replace the `then` of the promise that it returns.
    return Promise.resolve(applicationFailure(error)).then(settle)
  }
}

interface SettlementSteps<Result> {
  readonly begin: () => void
  readonly answer: () => Settling<Outcome<unknown>>
  readonly settle: (outcome: Outcome<unknown>) => Result
  /** Called once the operation has settled or failed to. */
  readonly end: () => void
}

/**
 * Settles an operation two turns after its layers answer or something interrupts it, or at once
 * if it begins interrupted. An interruption wins over an answer until then.
 */
export async function settleWithFirst<Result>(
  operation: Pick<Extent, 'cancellation' | 'interrupted'>,
  { begin, answer, settle, end }: SettlementSteps<Result>,
): Promise<Result> {
  try {
    begin()
    const outcome = operation.interrupted ?? (await firstOf(operation, answer))
    // The scope can be interrupted after the layers answer but before this resumes.
    return settle(operation.interrupted ?? outcome)
  } finally {
    end()
  }
}

/**
 * Resolves a turn after the layers answer or something interrupts the operation, as
 * `Promise.race` would. Racing them would cost about twice as much.
 */
function firstOf(
  operation: Pick<Extent, 'cancellation' | 'interrupted'>,
  answer: () => Settling<Outcome<unknown>>,
): Promise<Outcome<unknown>> {
  return new Promise((resolve, reject) => {
    let hasAnswered = false
    let early: Outcome<unknown> | undefined
    let isOver = false
    whenCancelled(operation.cancellation, () => {
      // Closing the operation cancels it too, and reading why would create an error for nobody.
      if (isOver) return
      const { interrupted } = operation
      if (interrupted === undefined) return
      // An interruption while the layers are being called still follows what they queued.
      if (hasAnswered) void Promise.resolve(interrupted).then(resolve)
      else early = interrupted
    })
    const answered = promised(answer)
    hasAnswered = true
    if (early) void Promise.resolve(early).then(resolve)
    answered.then((outcome) => {
      isOver = true
      resolve(outcome)
    }, reject)
  })
}

/** Ends an interrupted wait after everything above. Work that takes longer is left running. */
export async function endInterruptedWait(end: () => void): Promise<void> {
  for (let turn = 0; turn < TURNS_TO_END; turn++) await Promise.resolve()
  end()
}
