# @resiliencejs/execution

## Running work

Use `execute(work)` from `@resiliencejs/execution` to await a value or catch the original thrown
value. Use `executeOutcome(work)` to inspect a success, failure, rejection,
cancellation or timeout. It returns the preserved outcome plus a classification covering
retryability, health impact, an optional failure category and completion certainty. Both accept
synchronous or asynchronous work and pass it an attempt context with operation and attempt IDs and
monotonic start times. `compose(...policies)` returns a pipeline with the same two methods, nesting
policies and other pipelines outermost first.

## Writing a policy

Create a [policy](https://github.com/jtmthf/resilience/blob/main/packages/execution/src/policy.ts)
with `definePolicy({ name, wrap })`. Its `wrap(context, next)` calls `next()` to continue, or returns
`success(value)`, `failure(error)` or `rejected(error)` without running the work. To
supply a value of another type, state that type with `definePolicy<Added>({ suppliesValue: true, ... })`,
which the result type then includes.

## Classifying outcomes

Pass ordered
synchronous partial [classifiers](https://github.com/jtmthf/resilience/blob/main/packages/execution/src/classification.ts) as `classifiers` to
interpret returned values and exceptions without changing them, and `onDiagnostic` to receive
classifier failures without the outcome being replaced. Classifiers are not consulted about a timeout
or cancellation that kept the work from running. When you already hold an execution context
and invocation evidence, `classifyOutcome({ outcome, context, invoked })` from
`@resiliencejs/execution` classifies an existing `Outcome` directly.

## Safe repetition

Declare what repeating an operation does with the `semantics` option. An operation is
non-idempotent unless declared otherwise, and children never inherit a declaration or its key.
`checkRepetition({ semantics, attempts })` immediately reports whether another attempt is
[safe](https://github.com/jtmthf/resilience/blob/main/packages/execution/src/repetition.ts), with the reason if not.

A policy can repeat the work by
calling `next({ attemptType: 'retry' })` and can give each call its own shorter `deadline`. The
kernel checks safety whenever a call is about to invoke the work and rejects an unsafe one with an
`UnsafeRepetitionError` carrying the reason and any prior outcome. To decide first,
`next.checkRepetition()` reports safety with the same details. `next.shouldRepeat(outcome)` also
requires a retryable outcome, or an unknown one if you pass `{ retryUnknown: true }`. To choose
the policies downstream at run time, call `next.through(pipeline)`, which runs that pipeline around the rest within the same
operation. After a call times out or
is cancelled, `next.waitForOutstanding({ deadline })` can still return that attempt's actual result
instead of submitting the work again.

A policy can keep repeating for as long as it is safe. An operation releases each result once it is
delivered and keeps only what later safety checks and waits need, so neither memory use nor the cost
of a check grows with the number of finished attempts. Results that a policy or observer collects
remain its own responsibility.

## Overlapping attempts

A policy can also call `next({ attemptType: 'hedge' })` while an earlier call is still running, if
the declared semantics allow overlapping attempts. Returning the winner cancels unfinished calls, and
passing a call its own `signal` cancels that one sooner. Losing work keeps its resources until it
finishes, when observers see how it actually ended. It never replaces the winner.

## Observing execution

Pass `{ observers }` as the second argument to receive ordered operation, policy and attempt
[lifecycle events](https://github.com/jtmthf/resilience/blob/main/packages/execution/src/events.ts), which omit application values, errors and
attributes unless the `settlement` option selects them. Observers can also be shared through a
`runtime` or `pipeline.observe(...)`, and their failures only reach `onDiagnostic`. A policy can
publish its own `policy.custom.*` events with `context.emitEvent(type, payload)`.
`createRecordingObserver()` from `@resiliencejs/execution/testing`
records them. Pass a `runtime` with a virtual `time` and scripted `generateId` to replay them exactly.

## Tracing failures

For a failure outcome, `failureSource` distinguishes `application`, `policy` and
`policy-exception`. Returning `failure(error)` supplies a domain error. Throwing
from a policy reports `policy.failed` through `onDiagnostic`. A policy that returns
the outcome it received from `next()` preserves the error and its source.

```js
import { compose, definePolicy, failure } from '@resiliencejs/execution'
import { createRecordingObserver } from '@resiliencejs/execution/testing'

const error = new Error('quota lookup failed')
const outer = definePolicy({ name: 'outer', wrap: (_context, next) => next() })
const supplied = definePolicy({ name: 'supplied', wrap: async () => failure(error) })
const broken = definePolicy({
  name: 'broken',
  wrap() {
    throw error
  },
})

for (const policy of [supplied, broken]) {
  const recorder = createRecordingObserver()
  const diagnostics = []
  const outcome = await compose(outer, policy).executeOutcome(() => 'value', {
    observers: [recorder],
    onDiagnostic: ({ type }) => diagnostics.push(type),
  })

  if (outcome.kind === 'failure') {
    console.log(outcome.failureSource, outcome.policy?.name, diagnostics)
    // policy supplied []
    // policy-exception broken ['policy.failed']
  }
  console.log(recorder.events.filter(({ type }) => type === 'policy.exited').length) // 2
}
```

## Reusable operations

Bind repetition guarantees to reusable work with `operation(work, semantics)`. The constructors
`readOnly()`, `idempotent()`, `keyedIdempotent(key)` and `nonIdempotent()` are available from
`@resiliencejs/execution`. You can also supply a semantics object. Each execution gets a new operation
ID, while a keyed declaration retains the application key. Supply an abort signal, classifiers and
other execution options at the call site.

```ts
import { execute, operation, readOnly } from '@resiliencejs/execution'

const readStatus = operation(() => 'ready', readOnly())
const controller = new AbortController()
const status = await execute(readStatus, { signal: controller.signal })
```

A policy that repeats work can set `requiresSemantics: true` in `definePolicy` or `defineTransform`.
The requirement follows the policy through composition and observation. For `start`, `execute` and
`executeOutcome`, bind the declaration to the work or pass it at execution. Even dynamically assembled
pipelines check before starting work. Declaring `nonIdempotent()` still leaves every attempt subject
to the kernel's safety checks.

```ts
import { compose, definePolicy, operation, readOnly } from '@resiliencejs/execution'

const twice = definePolicy({
  name: 'twice',
  requiresSemantics: true,
  async wrap(_, next) {
    const first = await next()
    return first.kind === 'success' ? next() : first
  },
})
const pipeline = compose(twice)
const read = () => 'ready'
await pipeline.execute(operation(read, readOnly()))
await pipeline.executeOutcome(read, { semantics: readOnly() })
```
