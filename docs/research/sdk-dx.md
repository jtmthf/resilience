# Developer experience review of the existing SDK

Reviewed checkout `aa0d21e` as a TypeScript application developer starting with [the README](../../README.md). This is a walkthrough and a set of compiler and runtime checks. It does not measure how long new users take to learn the library. The scope is the core entry point, built-in policies and coordination of ordinary async calls. No proposed APIs are assumed.

## Where the current design works

| Task                     | Smallest useful call                                    | Assessment                                                                                                                                                                               |
| ------------------------ | ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Bound one call           | `timeout('2s').execute(load)`                           | The duration reads naturally. Pass the attempt signal through for cooperative cancellation.                                                                                              |
| Retry a read             | `retry().execute(load, { semantics: readOnly() })`      | One explicit safety decision. [The rationale](../adr/0014-require-semantics-for-repetition-policies.md) is worth keeping.                                                                |
| Add a total budget       | `compose(deadline('5s'), retry(), timeout('2s'))`       | The same execution method works on a policy and a pipeline. The nesting order is visible.                                                                                                |
| Recover after exhaustion | `compose(fallback(null), plan)`                         | The result includes the fallback in its inferred type.                                                                                                                                   |
| Share five slots         | `const slots = new Semaphore(5)` then `slots.run(load)` | Small enough to teach directly. This bounds active callbacks. Mapping an entire array into it still submits the whole array.                                                             |
| Follow late work         | `plan.start(load, options)`                             | The [handle](../../packages/execution/src/handle.ts) exposes the outcome and quiescence separately. [TaskGroup.track](../../packages/sync/src/task-group.ts) preserves that distinction. |

## Findings in priority order

### 1. Two natural nestings give different resource guarantees

A one-slot semaphore and a callback that ignores cancellation reproduce the difference. Hold the callback pending, wait for the caller to receive a timeout, then call `slots.tryAcquire()` before resolving the callback.

```ts
await slots.run(() => timeout('2s').execute(load))
```

The probe acquired the slot. The semaphore held it until the returned promise settled, which happened when the caller timed out. The underlying work was still running.

```ts
await timeout('2s').execute(({ signal }) => slots.run(load, { signal }))
```

The probe could not acquire the slot. The timeout now includes waiting for a permit, and the permit covers the actual callback. The signal interrupts a pending acquisition. To interrupt running work too, forward it inside the callback to a dependency that honors cancellation.

Both forms type-check. Choose according to what the slot protects and when the time budget starts. Put this example beside [the timeout example](../../packages/core/README.md#timeouts-and-deadlines). The [multi-page HTTP example](../../fixtures/compat/tests/http-example.ts) already demonstrates the second arrangement alongside session pooling and request coalescing.

### 2. TypeScript hides the correction for missing retry semantics

With `load: () => Promise<Job>`, both `retry().execute(load)` and a composed retry pipeline without semantics failed TypeScript 7.1.2 with TS2345 referring to `Operation<unknown>`. The message does not mention the missing option. The [runtime error](../../packages/execution/src/operation.ts) gives both fixes, supplying `{ semantics: readOnly() }` for an overlap-safe read or declaring the operation once. Put those alternatives next to each other in the first retry example. Preserve the explicit safety check.

### 3. Predicates are harder to use with objects than with strings

For a loader returning `Promise<{ done: boolean }>`, this fails with TS18046.

```ts
await poll({ until: (job) => job.done }).execute(load, { semantics: readOnly() })
```

The [poll policy](../../packages/policies/src/poll.ts) is configured before the operation type is known. A success check inside `retry({ when })` also leaves the value unknown. The [string example](../../fixtures/compat/tests/poll-example.ts) works because equality accepts unknown. Projecting the loader result to a boolean works if the caller needs only that flag. To keep the full object, narrow the observation.

```ts
const done = poll({
  until: (job) => typeof job === 'object' && job !== null && 'done' in job && job.done === true,
})
```

This is a concrete place to evaluate better type inference. A larger collection API would leave this friction untouched.

### 4. A custom retry predicate replaces the defaults

In a two-attempt read, the first call threw and the second would return 200. The default policy made two calls and returned 200. Adding only `when: o => o.kind === 'success' && o.value === 503` made one call and triggered the outer fallback. The [policy reference](../../packages/policies/README.md#retry) explains the replacement rule. The [HTTP classifier](../../packages/core/README.md#http-error-responses) shows how to add 503 handling while preserving defaults. Present the distinction before the first customization example.

### 5. The shortest path is spread across several documents

The [root guide](../../README.md#choose-a-policy) organizes policies by goal. The [core package](../../packages/core/README.md) opens with a full HTTP example including a classifier and injected runtime. Its concurrency section points to the [developer guide](../developer-guide.md#choose-a-synchronization-primitive), which links to a [writer example](../../fixtures/compat/tests/semaphore-example.ts) that imports sync and also teaches explicit disposal. All the pieces are useful, but a developer can limit five calls with one core import and no manual permit management. Show that first.

## Verification

Ran `pnpm exec turbo run typecheck test --filter=@fixture/compat --force` from the root. All 110 fixture tests passed on Node. Checked the successful calls separately against built package declarations with strict TypeScript 7.0.2 and 7.1.2, NodeNext and ES2024. The negative diagnostic examples used 7.1.2. Ran the semaphore and retry comparisons against the built core entry point on Node. These targeted checks do not cover other runtimes or package publication.
