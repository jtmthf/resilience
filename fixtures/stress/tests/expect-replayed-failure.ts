import { expect } from 'vitest'
import { executeWorkload, type Workload, type WorkloadRunResult } from '../src/harness.ts'
import { RETAINED_LIMIT } from '../src/retention.ts'
import { nextTurn } from '../src/semaphore.ts'

/** Checks that a workload reports its defect, and the same way when replayed. */
export async function expectReplayedFailure(workload: Workload, message: RegExp): Promise<void> {
  const first = await executeWorkload(workload, { seed: 7n })
  const replay = await executeWorkload(workload, { seed: 7n })
  // An error that nothing observes would end the stress command before it runs the other workloads.
  await nextTurn()
  expect(first.output).toContain(`Replay: pnpm check:stress ${workload.name} --seed 7`)
  expectSameFailure({ first, replay, message })
}

export function expectSameFailure({
  first,
  replay,
  message,
}: {
  readonly first: WorkloadRunResult
  readonly replay: WorkloadRunResult
  readonly message: RegExp
}): void {
  expect(first.ok).toBe(false)
  expect(first.output).toMatch(message)
  expect(replay.ok).toBe(false)
  expect(replay.output).toMatch(message)
  expect(comparableFailure(replay.output)).toBe(comparableFailure(first.output))
}

// Collection can leave a few stack references alive. Only the failing measurement
// varies, and verifyRetained writes it to both the error and the last trace entry.
function comparableFailure(output: string): string {
  const lines = output.split('\n')
  const error = lines[1] ?? ''
  const count = /^Error: Retained (\d+) tracked objects after quiescence \(limit \d+\)$/.exec(
    error,
  )?.[1]
  if (count === undefined) return output

  expect(error).toBe(
    `Error: Retained ${count} tracked objects after quiescence (limit ${RETAINED_LIMIT})`,
  )
  expect(Number(count)).toBeGreaterThan(RETAINED_LIMIT)
  const last = lines.at(-2) ?? ''
  expect(last.replace(/^  #\d+ /, '')).toBe(`retained retained=${count} limit=${RETAINED_LIMIT}`)
  lines[1] = error.replace(count, '<count>')
  lines[lines.length - 2] = last.replace(`retained=${count}`, 'retained=<count>')
  return lines.join('\n')
}
