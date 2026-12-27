import { createRecordingObserver } from '../src/testing.js'
import { expect, it } from '@fixture/test-runner'
import { ScopeDisposedError } from '@resiliencejs/cancellation'
import {
  AttributeKey,
  compose,
  definePolicy,
  rejected,
  RejectionError,
  start,
  type AttemptContext,
  type ExecutionHandle,
} from '../src/index.js'

const successClassification = {
  retryability: 'non-retryable',
  healthImpact: 'healthy',
  completionCertainty: 'completed',
} as const

const cancelledAfterInvocationClassification = {
  retryability: 'non-retryable',
  healthImpact: 'neutral',
  failureCategory: 'cancelled',
  completionCertainty: 'unknown',
} as const

it('settles on return or throw but tracks unfinished children until they drain', async () => {
  for (const fail of [false, true]) {
    const { pending, release } = gate()
    let saved!: AttemptContext
    let child!: ExecutionHandle<void>
    const handle = start((parent) => {
      saved = parent
      child = start(() => pending, { parent })
      if (fail) throw new Error('failed')
      return 42
    })
    expect((await handle.outcome).kind).toBe(fail ? 'failure' : 'success')
    expect((await child.outcome).kind).toBe('cancelled')
    expect(() => start(() => 0, { parent: saved })).toThrow(ScopeDisposedError)
    expect(handle.outstandingWork).toBe(1)
    release()
    await handle.quiescence
    expect(handle.outstandingWork).toBe(0)
  }
})

it('interrupts unfinished work immediately and releases resources inside out after use', async () => {
  const log: string[] = []
  const { pending, release } = gate()
  const handle = start((parent) => {
    parent.onCancel(() => {
      log.push('unexpected')
    })
    parent.defer(() => {
      log.push('parent')
    })
    start(
      async (child) => {
        child.onCancel(() => {
          log.push('interrupt')
        })
        const connection = child.use({
          name: 'connection',
          [Symbol.dispose]() {
            log.push('dispose')
          },
        })
        child.use({
          async [Symbol.asyncDispose]() {
            await Promise.resolve()
            log.push('async')
          },
        })
        await pending
        log.push(connection.name)
      },
      { parent },
    )
    return 1
  })
  expect(await handle.outcome).toEqual({
    kind: 'success',
    value: 1,
    classification: successClassification,
  })
  expect(log).toEqual(['interrupt'])
  release()
  await handle.quiescence
  expect(log).toEqual(['interrupt', 'connection', 'async', 'dispose', 'parent'])
})

it('reports failed cleanup privately and continues without changing the result', async () => {
  const recorder = createRecordingObserver()
  const errors: unknown[] = []
  const failure = new Error('private')
  let released = false
  const handle = start(
    (context) => {
      context.defer(() => {
        released = true
      })
      context.use({
        [Symbol.asyncDispose]() {
          return Promise.reject(failure)
        },
      })
      context.defer(() => {
        throw 42
      })
      return 'paid'
    },
    {
      observers: [recorder],
      onDiagnostic(diagnostic) {
        errors.push(diagnostic.error)
        throw new Error('broken diagnostics')
      },
    },
  )
  await handle.quiescence
  expect(await handle.outcome).toEqual({
    kind: 'success',
    value: 'paid',
    classification: successClassification,
  })
  expect(released).toBe(true)
  expect(errors).toEqual([42, failure])
  expect(recorder.events.slice(-3).map((event) => event.type)).toEqual([
    'cleanup.failed',
    'cleanup.failed',
    'operation.quiescent',
  ])
  expect(recorder.events.some((event) => 'error' in event)).toBe(false)
})

it('isolates concurrent branches and an independent root', async () => {
  const key = new AttributeKey<string>('branch')
  const { pending, release } = gate()
  const root = start(() => pending)
  const handle = start(async (parent) => {
    const children = ['left', 'right'].map((name) =>
      start(
        async (child) => {
          await pending
          return [child.operation.parentId, child.attributes.get(key)]
        },
        { parent: parent.withAttribute(key, name) },
      ),
    )
    const [left, right] = children
    if (!left || !right) throw new Error('Missing child')
    left.cancel('left only')
    release()
    return Promise.all([left.outcome, right.outcome])
  })
  expect(await handle.outcome).toEqual({
    kind: 'success',
    classification: successClassification,
    value: [
      {
        kind: 'cancelled',
        error: 'left only',
        classification: cancelledAfterInvocationClassification,
      },
      {
        kind: 'success',
        value: [handle.operationId, 'right'],
        classification: successClassification,
      },
    ],
  })
  expect((await root.outcome).kind).toBe('success')
  await handle.quiescence
})

/* oxlint-disable unicorn/no-thenable -- Exercise promise assimilation at the work and disposal boundaries. */
it('closes the attempt before a saved context can start work after synchronous return', async () => {
  let saved!: AttemptContext
  const handle = start((context) => {
    saved = context
    return { then: 0 }
  })
  expect(() => start(() => 0, { parent: saved })).toThrow(ScopeDisposedError)
  await handle.quiescence
})

function gate() {
  let release!: () => void
  const pending = new Promise<void>((resolve) => {
    release = resolve
  })
  return { pending, release }
}

it('ignores the return value of a synchronous disposer', async () => {
  let reads = 0
  const handle = start((context) => {
    context.use({
      [Symbol.dispose]() {
        return {
          get then() {
            reads++
            return undefined
          },
        }
      },
    })
  })
  await handle.quiescence
  expect(reads).toBe(0)
})

it('reads a thenable once and keeps its scope open through fulfillment', async () => {
  let reads = 0
  const handle = start((context) => ({
    get then() {
      reads++
      return (resolve: (value: number) => void) => {
        context.defer(() => {})
        resolve(42)
      }
    },
  }))
  expect(await handle.outcome).toEqual({
    kind: 'success',
    value: 42,
    classification: successClassification,
  })
  expect(reads).toBe(1)
})

it('fails work whose promise throws from a `then` of its own', async () => {
  const unusable = new Error('unusable')
  const handle = start(() =>
    Object.assign(Promise.resolve('value'), {
      then() {
        throw unusable
      },
    }),
  )
  expect(await handle.outcome).toMatchObject({
    kind: 'failure',
    failureSource: 'application',
    error: unusable,
  })
  await handle.quiescence
  expect(handle.outstandingWork).toBe(0)
})

/* oxlint-enable unicorn/no-thenable */

it('continues cleanup if accessing the diagnostic handler throws', async () => {
  let released = false
  const handle = start(
    (context) => {
      context.defer(() => {
        released = true
      })
      context.defer(() => {
        throw new Error('cleanup failed')
      })
    },
    {
      get onDiagnostic(): never {
        throw new Error('unavailable')
      },
    },
  )
  await handle.quiescence
  expect(released).toBe(true)
})

it('keeps policy resources alive while an abandoned attempt drains', async () => {
  const { pending, release } = gate()
  const log: string[] = []
  const early = definePolicy({
    name: 'early',
    async wrap(context, next) {
      context.defer(() => {
        log.push('policy')
      })
      void next()
      return rejected(new RejectionError())
    },
  })
  const handle = compose(early).start(async (context) => {
    context.onCancel(() => {
      log.push('interrupt')
    })
    context.defer(() => {
      log.push('attempt')
    })
    await pending
  })
  expect((await handle.outcome).kind).toBe('rejected')
  expect(log).toEqual(['interrupt'])
  release()
  await handle.quiescence
  expect(log).toEqual(['interrupt', 'attempt', 'policy'])
})

it('waits for what an interrupt returns before releasing resources', async () => {
  const { pending, release } = gate()
  const log: string[] = []
  const stopping = definePolicy({
    name: 'stopping',
    wrap(context, next) {
      context.defer(() => {
        log.push('released')
      })
      context.onCancel(async () => {
        await pending
        log.push('stopped')
      })
      return next()
    },
  })
  const handle = compose(stopping).start(() => pending)
  handle.cancel()
  expect((await handle.outcome).kind).toBe('cancelled')
  expect(log).toEqual([])
  release()
  await handle.quiescence
  expect(log).toEqual(['stopped', 'released'])
})
