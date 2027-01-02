import { ResilienceError } from '@resiliencejs/cancellation'
import type { ShutdownReport } from './shutdown-report.js'

// Apart from the errors of queues, so that an application with just a queue leaves it out.
// A registered symbol is shared by every installed copy of the package. A change to what it
// guarantees requires a new identifier.
const SHUTDOWN_ERROR = Symbol.for('@resiliencejs/ShutdownError')

/**
 * The reason a block that declared a `Shutdown` with `await using` fails at its end, unless every
 * component stopped in time and without failing. `run()` returns the report instead.
 */
export class ShutdownError extends ResilienceError {
  readonly code = 'ERR_SHUTDOWN'
  readonly report: ShutdownReport

  constructor(report: ShutdownReport) {
    super(
      report.kind === 'incomplete'
        ? `The shutdown is incomplete. Still stopping: ${report.stopping.join(', ')}`
        : `Components failed to stop: ${namesOf(report.failures)}`,
    )
    this.name = 'ShutdownError'
    this.report = report
  }

  static {
    Object.defineProperty(this.prototype, SHUTDOWN_ERROR, { value: true })
  }

  static override is(this: void, value: unknown): value is ShutdownError {
    return typeof value === 'object' && value !== null && SHUTDOWN_ERROR in value
  }
}

const namesOf = (failures: ShutdownReport['failures']): string =>
  [...new Set(failures.map(({ component }) => component))].join(', ')
