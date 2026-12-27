// The example in packages/policies/README.md, run on every supported host.
import { compose, fallback, timeout, when } from '@resiliencejs/core'

type Report = (signal: AbortSignal) => string | Promise<string>

// Exports get longer. Anything else is quick and can settle for an empty report.
const pipeline = when(({ operation }) => operation.name === 'export', {
  use: timeout('30s'),
  otherwise: compose(fallback(null), timeout('2s')),
})

export function readReport(name: string, report: Report): Promise<string | null> {
  return pipeline.execute(({ signal }) => report(signal), { name })
}
