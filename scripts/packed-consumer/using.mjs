import { createResource } from '@fixture/alpha/compat'

export function runUsingScenario() {
  const normal = []
  {
    using resource = createResource(normal, 'using')
    normal.push(resource ? 'body' : 'missing')
  }

  const failure = []
  try {
    {
      using resource = createResource(failure, 'error')
      failure.push(resource ? 'throwing' : 'missing')
      throw new Error('expected')
    }
  } catch (error) {
    failure.push(error instanceof Error ? error.message : String(error))
  }

  return { normal, failure }
}
