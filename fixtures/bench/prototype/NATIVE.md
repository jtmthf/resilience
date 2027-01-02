# Guarding native Effect attempts

Can Effect own composition while Resilience decides whether another physical call can start? Run this from an installed workspace root.

```sh
pnpm exec turbo run build --filter=@resiliencejs/core && node fixtures/bench/prototype/native-demo.ts
```

[The demo](native-demo.ts) uses Effect 4.2.2 from the benchmark fixture. The [synchronous history](reservation.ts) now serves the Promise interpreter, Effect interpreter and [native integration](native-effect.ts). It depends on the local build of the SDK's repetition decision function. The extraction is confined to the experiment.

## Where the guard belongs

```ts
const lookup = guard({ semantics: readOnly() }, () =>
  Effect.flatMap(Catalog, (service) => service.lookup),
)
const read = lookup(({ attempt }) =>
  Effect.retry(attempt, {
    schedule: Schedule.recurs(2),
    while: (error) => error === 'offline',
  }),
)
```

Each evaluation of `read` creates one history. Re-evaluating `attempt` checks and reserves against that same history. The guard installs a finalizer before reserving. Success and typed failure supply completion evidence. Defects and interruption propagate through Effect and leave uncertainty about the intended effect. An unsafe invocation fails with `UnsafeRepeat` and its reason. The service requirement and original typed failures remain visible.

**Put retry inside the operation.** The demo deliberately retries a simulated non-idempotent write in both positions. An ambiguous failure followed by retry inside the guard produces one physical submission. Retrying the wrapper creates a fresh history and submits twice. A client's internal retries are also invisible. The guarded leaf must represent a single physical attempt.

## Cancellation boundary

Native work uses fiber exit to mark the end of tracked work. A Promise that ignores cancellation needs the `transport` helper. It forwards the interruption signal and hands responsibility for settlement to the underlying Promise. The demo observes timeout, an unsafe overlap refusal, the original receipt and finally a prior completion refusal. There is only one submission.

`drain` waits for local outstanding work and returns the last physical result. It can wait forever. Bound the wait and interpret the raw result before passing it through application transformations. It cannot recover an arbitrary policy result, detect a hidden request or prove that a remote write never reached the server. The caller must supply accurate evidence and transmit any declared key.

## Measurements and verdict

[Results](NATIVE-RESULTS.md) and [raw samples](native.jsonl) compare native Effect alone (EU), native Effect with the guard (EN) and the earlier interpreter (EX). Run from this directory with Node 26.15.1 on an idle machine.

```sh
pnpm exec tsc -p .
node bench.ts --native single pipeline retry > local.jsonl
node report.ts local.jsonl
```

The worker checks the value and invocation count before measuring. Each path runs three times in separate processes, reversing order in the middle round. The paired EU and EN paths use identical Effect operators. The interpreter implements its own timeout and retry rules. These measurements on a shared macOS arm64 host show costs for this workload, with no simulated network latency.

The guard added about 1 µs and 3.2 KB on immediate success under retry alone. Removing a redundant interruptibility mask and installing the exit handler before reservation reduced median allocation only slightly, from 6,807 to 6,619 bytes. On nested success, EN took 3.19 µs against 6.86 for EX. When the third call succeeded, EN took 48.87 µs against 14.91 for EX. Bare Effect itself took 41.62 µs in that case, so the guard accounts for only part of the difference.

**Keep the shared reservation boundary.** Native Effect composition preserves the application's error and service types and works without a second policy interpreter. It has a measurable cost and a scope hazard. Before publishing an integration, evaluate an API that places the retry schedule inside the guard by construction. Leave the production Promise kernel unchanged.
