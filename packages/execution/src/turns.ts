import { whenCancelled } from '@resilience/cancellation/internal'
import type { Extent } from './extent.js'
import { applicationFailure, success, type Outcome, type WorkOutcome } from './outcome.js'
import { promised, type Settling } from './settling.js'

// What follows an interruption happens in this order, counted in microtasks. The functions here
// each take a fixed number of them to keep that order, so change them together.
//
// 1. Work that stops at once settles its promise.
// 2. Its attempt settles, and so does the operation if that was interrupted.
// 3. The interrupted wait ends, and the policies around it act.

/** Settles an attempt one turn after its work does, or after the work returned an outcome. */
export function followWork<Result>(
  called: Promise<unknown> | WorkOutcome,
  settle: (outcome: WorkOutcome) => Settling<Result>,
): Promise<Result> {
  return called instanceof Promise
    ? called.then(
        (value) => settle(success(value)),
        (error: unknown) => settle(applicationFailure(error)),
      )
    : Promise.resolve(called).then(settle)
}

interface Settlement<Result> {
  readonly begin: () => void
  readonly answer: () => Settling<Outcome<unknown>>
  readonly settle: (outcome: Outcome<unknown>) => Result
  /** Called once the operation has settled or failed to. */
  readonly end: () => void
}

/**
 * Settles an operation with the first of an answer from its layers and an interruption, two
 * turns after either.
 */
export async function settleWithFirst<Result>(
  operation: Pick<Extent, 'cancellation' | 'interrupted'>,
  { begin, answer, settle, end }: Settlement<Result>,
): Promise<Result> {
  try {
    begin()
    const outcome =
      operation.interrupted ?? (await Promise.race([untilInterrupted(), promised(answer)]))
    // The scope can be interrupted after the layers answer but before this resumes.
    return settle(operation.interrupted ?? outcome)
  } finally {
    end()
  }

  function untilInterrupted(): Promise<Outcome<unknown>> {
    return new Promise((resolve) => {
      whenCancelled(operation.cancellation, () => {
        const { interrupted } = operation
        if (interrupted) resolve(interrupted)
      })
    })
  }
}

/** Ends an interrupted wait after everything above. Work that takes longer is left running. */
export async function endInterruptedWait(end: () => void): Promise<void> {
  for (let turn = 0; turn < 3; turn++) await Promise.resolve()
  end()
}
