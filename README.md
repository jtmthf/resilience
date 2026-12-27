# Resilience

A TypeScript workspace for resilience primitives, policies and optional platform adapters.
Start with [`@resilience/core`](packages/core/README.md), a single import for execution, composition,
built-in policies, durations and schedules. It re-exports selected APIs from the packages below, which also work on
their own. It stays private until publishing is enabled.

Follow the [developer guide](docs/developer-guide.md) to run the examples and choose policies.

`@resilience/time` provides exact elapsed [Durations](packages/time/src/duration.ts), immutable
wall-clock and monotonic instants, and structural `Clock`, `Timer`, `Sleeper` and `TimeSource`
contracts. It stays private until publishing is enabled. Import `systemClock`, `systemTimer`
and `systemSleeper` separately from `@resilience/time/system` or use `systemTimeSource` for all
three. Call `schedule(duration, callback)` for a one-shot handle with `cancel()`, or await
`sleep(duration, signal?)` for a delay that rejects with the original abort reason.
In tests, `createVirtualClock()` from `@resilience/time/testing` supplies a `TimeSource` that
moves only when advanced. The [VirtualClock contract](packages/time/src/virtual-clock.ts)
documents its synchronous and asynchronous controls, failure behavior and execution limit.
Use `execute(work)` from `@resilience/execution` to await a value or catch the original thrown
value. Use `executeOutcome(work)` to inspect a success, failure, rejection,
cancellation or timeout; it returns the preserved outcome plus a classification covering
retryability, health impact, an optional failure category and completion certainty. Both accept
synchronous or asynchronous work and pass it an attempt context with operation and attempt IDs and
monotonic start times. `compose(...policies)` returns a pipeline with the same two methods, nesting
policies and other pipelines outermost first. Create a [policy](packages/execution/src/policy.ts)
with `definePolicy({ name, wrap })`. Its `wrap(context, next)` calls `next()` to continue, or returns
`success(value)`, `failure(error)` or `rejected(error)` without running the work. To
supply a value of another type, state that type with `definePolicy<Added>({ suppliesValue: true, ... })`,
which the result type then includes. Pass ordered
synchronous partial [classifiers](packages/execution/src/classification.ts) as `classifiers` to
interpret returned values and exceptions without changing them, and `onDiagnostic` to receive
classifier failures without the outcome being replaced. Classifiers are not consulted about a timeout
or cancellation that kept the work from running. When you already hold an execution context
and invocation evidence, `classifyOutcome({ outcome, context, invoked })` from
`@resilience/execution` classifies an existing `Outcome` directly.
Declare what repeating an operation does with the `semantics` option. An operation is
non-idempotent unless declared otherwise, and children never inherit a declaration or its key.
`checkRepetition({ semantics, attempts })` immediately reports whether another attempt is
[safe](packages/execution/src/repetition.ts), with the reason if not. A policy can repeat the work by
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
A policy can also call `next({ attemptType: 'hedge' })` while an earlier call is still running, if
the declared semantics allow overlapping attempts. Returning the winner cancels unfinished calls, and
passing a call its own `signal` cancels that one sooner. Losing work keeps its resources until it
finishes, when observers see how it actually ended. It never replaces the winner.
Pass `{ observers }` as the second argument to receive ordered operation, policy and attempt
[lifecycle events](packages/execution/src/events.ts), which omit application values, errors and
attributes unless the `settlement` option selects them. Observers can also be shared through a
`runtime` or `pipeline.observe(...)`, and their failures only reach `onDiagnostic`. A policy can
publish its own `policy.custom.*` events with `context.emitEvent(type, payload)`.
`createRecordingObserver()` from `@resilience/execution/testing`
records them. Pass a `runtime` with a virtual `time` and scripted `generateId` to replay them exactly.

For a failure outcome, `failureSource` distinguishes `application`, `policy` and
`policy-exception`. Returning `failure(error)` supplies a domain error. Throwing
from a policy reports `policy.failed` through `onDiagnostic`. A policy that returns
the outcome it received from `next()` preserves the error and its source.

```js
import { compose, definePolicy, failure } from '@resilience/execution'
import { createRecordingObserver } from '@resilience/execution/testing'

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

`@resilience/policies` provides the [built-in policies](packages/policies/README.md). Each one runs
work directly or joins other policies in `compose()`. `timeout('2s')` limits each entry to downstream
work, while `deadline('10s')` limits it to one budget measured from the start of the operation,
however often it is entered. `retry()` makes up to three calls with jittered backoff and requires
explicit operation semantics. `repeat({ times, until })` calls successful work again until a count,
predicate or schedule stops it, with the same requirement. Its `collect` option returns every result, or
the latest few, as an array. `poll({ until })` waits a second between
observations until a value is accepted, and fails with `PollingExhaustedError` if 30 observations are not enough.
`fallback(value)` recovers from an unsuccessful outcome with a constant or a provider's result, and the
result type widens to match. `when(predicate, { use, otherwise })` chooses between two branches from the execution context. It stays private until publishing is enabled.

Bind repetition guarantees to reusable work with `operation(work, semantics)`. The constructors
`readOnly()`, `idempotent()`, `keyedIdempotent(key)` and `nonIdempotent()` are available from
`@resilience/execution`. You can also supply a semantics object. Each execution gets a new operation
ID, while a keyed declaration retains the application key. Supply an abort signal, classifiers and
other execution options at the call site.

```ts
import { execute, operation, readOnly } from '@resilience/execution'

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
import { compose, definePolicy, operation, readOnly } from '@resilience/execution'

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

`@resilience/schedule` provides reusable [schedules](packages/schedule/README.md) that decide
whether and when work may recur, leaving waiting and execution to the caller. Duration inputs such
as fixed intervals, backoff bounds and schedule combinators accept `Duration` values or duration
strings parsed at construction. Its
`@resilience/schedule/testing` entry point supplies seeded and scripted random sources, and it
also stays private until publishing is enabled.
`@resilience/cancellation` groups work into scopes. `createCancellationScope({ parent, signal })`
returns a scope with a native `signal`, `cancel(reason?)` and `dispose()`, and also works with
`using`. `scope.cancellation` pairs the original reason with the source that won, so a caller's
abort carrying a `DeadlineExceededError` stays distinct from an enforced deadline.
`withCancellationScope(callback, options?)` disposes its scope when the callback settles. Its
errors extend `ResilienceError`, and guards such as `DeadlineExceededError.is(value)` recognize them
across installed copies. The [CancellationScope contract](packages/cancellation/src/scope.ts)
documents reasons, propagation and ownership. It stays private until publishing is enabled too.
`@resilience/decimal` is internal. It reads numbers by their shortest decimal representation for
the time and schedule packages, which bundle it, so it is never published or installed by consumers.
Time and cancellation each bundle `@resilience/subscription` to manage external abort signals.
They keep independent registries and notification order as described in [ADR 0007](docs/adr/0007-own-scope-subscriptions.md).

## Getting started

Use the Node.js version in [`.node-version`](.node-version) for development and the pnpm
version pinned in [`package.json`](package.json). The minimum supported runtime and
TypeScript versions are recorded in the [compatibility baseline](docs/compatibility.md).
Install pnpm once if needed.

```sh
npm install --global pnpm@12.30.1
pnpm install --frozen-lockfile
```

Bun and Deno are needed only for `pnpm check:compat`. With [mise](https://mise.jdx.dev),
`mise install` provides the versions pinned in [`mise.toml`](mise.toml), which match the
documented minimums. CI reads the same file for its minimum Bun and Deno versions.

The workspace catalog pins shared tool versions. pnpm rejects workspace dependency
cycles during installation. After changing dependencies, run `pnpm install` and
commit the updated lockfile.

## Everyday checks

Run `pnpm check` for the same build, formatting, lint, type, test and knip checks as CI.
Turbo runs independent tasks in parallel and caches each result. Use `pnpm format`
to apply formatting. Run `pnpm check:compat` for the second CI job after installing
the [additional runtimes](#packaging-and-compatibility).

You can run `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build` and
`pnpm format:check` separately. Turbo builds upstream declarations before lint,
type checking and tests. For example, linting cancellation builds time first.
The portable suites belong to [`@fixture/compat`](fixtures/compat/package.json), so add
each new public package to its dependencies.

TypeScript checks source, tests and build configurations. Knip checks dependency
declarations and ignores the private packages bundled into their consumers. Schedule
also checks its source with ES-only declarations because its test tools
need DOM types. The [coding standards](CODING_STANDARDS.md) cover the
judgement calls that these tools cannot check.

To work on a single package or fixture, filter the task from the workspace root.

```sh
pnpm exec turbo run build --filter=@resilience/schedule
pnpm exec turbo run test --filter=@resilience/time
```

To replay a failing property, temporarily pass the reported `{ seed, path }` as the
second argument to the failing `assert` call, for example in
[the Duration properties](packages/time/tests/duration.property.portable.test.ts), and rerun that
package's test command. Remove the replay options afterward.

## Packaging and compatibility

`pnpm check:compat` runs shared package tests in Node.js, Chromium, Cloudflare
Workers, Bun and Deno, along with host capability probes and a deterministic replay
of the built packages. Use `*.portable.test.ts` for shared cases. See
[choosing a test](docs/compatibility.md#choosing-a-test) for runner-specific cases.

Builds run tsdown with publint and reject imports outside each package's declared
dependencies. `pnpm check` also runs knip against dependency declarations and typechecks
the shared build configuration. Compatibility checks run entirely from the workspace
against built entry points and declarations. The packed tarball install check is retired
while publishing is disabled and returns with publishing.

To reproduce locally, install the minimum Bun and Deno versions from the
[compatibility baseline](docs/compatibility.md), install the pinned workspace
dependencies and the Playwright Chromium build, then run the compatibility checks:

```sh
bun --version   # at least 1.5.0
deno --version  # at least 2.9.9
pnpm install --frozen-lockfile
pnpm --filter @fixture/compat exec playwright install chromium
pnpm check:compat
```

## Project scope

[Phase 2](docs/phase-2.md) is complete. Its time, cancellation and scheduling primitives support deterministic tests through virtual time and reproducible randomness. The [compatibility baseline](docs/compatibility.md) records the minimum runtime and TypeScript versions and the launch decisions for Temporal, explicit resource management and `Promise.withResolvers`.

[Phase 1](docs/phase-1.md) records the original tooling exercises. Publishing is
disabled. Revisit native pnpm change records, versioning and publication when
the first public package is ready. Keep production packages under `packages/*`
and fixtures private.

[Architecture decisions](docs/adr/0001-defer-concrete-architecture.md) defer
production design until requirements are clear. The [portable core decision](docs/adr/0002-portable-core.md)
applies to all primitives and policies. [ADR 0006](docs/adr/0006-launch-capability-baseline.md)
records the launch capability decision.
