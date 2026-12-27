// Demonstrates the cost of retrying a client that already retries.
import {
  compose,
  definePolicy,
  immediate,
  readOnly,
  retry,
  type LifecycleObserver,
} from '@resiliencejs/core'

const reportCall = definePolicy({
  name: 'catalog',
  async wrap(context, next) {
    const outcome = await next()
    context.emitEvent('policy.custom.catalog.finished', () => ({ kind: outcome.kind }))
    return outcome
  },
})

// Immediate retries make the count reproducible. Use backoff for a real dependency.
const pipeline = compose(
  retry({ maxAttempts: 2, schedule: immediate() }),
  reportCall,
  retry({ maxAttempts: 3, schedule: immediate() }),
)

export function readCatalog(load: () => string, observer: LifecycleObserver): Promise<string> {
  return pipeline.execute(load, { semantics: readOnly(), observers: [observer] })
}
