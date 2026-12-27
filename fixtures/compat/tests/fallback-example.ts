// The example in packages/policies/README.md, run on every supported host.
import { compose, fallback } from '@resiliencejs/core'

interface Sources {
  readonly load: () => string
  readonly cache: () => Promise<string>
}

export function readPlan({ load, cache }: Sources): Promise<string> {
  const pipeline = compose(
    fallback('free'),
    fallback(() => cache()),
  )
  return pipeline.execute(load)
}
