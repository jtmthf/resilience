import { describeValue } from './describe.ts'
import { FailureTrace, formatTraceEntry } from './trace.ts'

export interface WorkloadContext {
  readonly seed: bigint
  readonly trace: FailureTrace
}

export interface WorkloadReport {
  readonly operations: number
  readonly retained?: number
}

export interface Workload {
  readonly name: string
  readonly description: string
  readonly minimum: number
  readonly seed: bigint
  readonly run: (context: WorkloadContext) => Promise<WorkloadReport>
}

export interface WorkloadRunResult {
  readonly ok: boolean
  readonly output: string
}

function formatSuccess({
  workload,
  seed,
  report,
}: {
  readonly workload: Workload
  readonly seed: bigint
  readonly report: WorkloadReport
}): string {
  const retained = report.retained === undefined ? '' : ` retained=${report.retained}`
  return `PASS ${workload.name} seed=${seed} operations=${report.operations}${retained}`
}

function formatFailure({
  workload,
  seed,
  error,
  trace,
}: {
  readonly workload: Workload
  readonly seed: bigint
  readonly error: unknown
  readonly trace: FailureTrace
}): string {
  const errorText =
    error instanceof Error ? `${error.name}: ${error.message}` : describeValue(error)
  const entries = trace.entries()
  const traceText =
    entries.length === 0
      ? '  (no actions recorded)'
      : entries.map((entry) => `  ${formatTraceEntry(entry)}`).join('\n')
  const noun = trace.length === 1 ? 'action' : 'actions'
  return [
    `FAIL ${workload.name} seed=${seed}`,
    errorText,
    `Trace (last ${entries.length} of ${trace.length} recorded ${noun}):`,
    traceText,
    `Replay: pnpm check:stress ${workload.name} --seed ${seed}`,
  ].join('\n')
}

export async function executeWorkload(
  workload: Workload,
  seed: bigint,
): Promise<WorkloadRunResult> {
  const trace = new FailureTrace()
  try {
    const report = await workload.run({ seed, trace })
    if (report.operations < workload.minimum) {
      throw new RangeError(
        `${report.operations} operations is below the minimum of ${workload.minimum}`,
      )
    }
    return { ok: true, output: formatSuccess({ workload, seed, report }) }
  } catch (error) {
    return { ok: false, output: formatFailure({ workload, seed, error, trace }) }
  }
}
