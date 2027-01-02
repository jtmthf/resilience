# Extracting the execution core

This walkthrough describes an unshipped experiment based on `aa0d21e`. See [why we paused](effect.md#why-we-paused) and the [archived proposal](execution-core-spec.md). Source links point to the original kernel where available. Names of experimental types and tests refer to the local experiment.

The first three extractions keep the existing Promise execution paths and public imports. The test for each is whether a caller can exercise the decision synchronously, without constructing a Promise, installing a timer or supplying a cancellation scope.

## Trace one call inward

1. [Pipeline entry points](../../packages/execution/src/compose.ts) share a [plan](../../packages/execution/src/plan.ts). `execute` tries [deferred execution](../../packages/execution/src/deferred.ts). `start` and `executeOutcome` use [the full operation](../../packages/execution/src/launch.ts).
2. On the full path, [policy invocation](../../packages/execution/src/policy-invocation.ts) gives each policy a [continuation](../../packages/execution/src/continuation.ts). A continuation can invoke downstream repeatedly, introduce a branch or narrow a time limit. Every path to physical work converges on [attempt invocation](../../packages/execution/src/attempt-invocation.ts).
3. The deferred path can repeat sequential failures before an operation exists. It checks [the same repetition rules](../../packages/execution/src/repetition.ts) against the evidence those failures provide. If a context read forces a full operation, the history resumes with the previous failures and joins the current call. See [ADR 0020](../adr/0020-create-an-operation-when-something-needs-it.md).
4. [Work invocation](../../packages/execution/src/work.ts) distinguishes plain values, thrown errors and thenables. [Turn ordering](../../packages/execution/src/turns.ts) determines when completion becomes observable. Those are Promise responsibilities.

## What ran synchronously in the experiment

### Attempt history

[AttemptHistory](../../packages/execution/src/attempts.ts) checks safety and records a reservation in one call. A reservation prevents unsafe overlap before work starts. Withdrawal removes that reservation. Once invoked, an attempt remains outstanding until its actual result arrives. Settlement records evidence before notifying any late-result wait. This preserves [the invocation rule](../adr/0010-enforce-repetition-safety-at-invocation.md) even when a notification immediately requests another attempt.

A late-result wait takes a snapshot of abandoned attempts. The history reports the first success or the last available result and returns a detach function for a pending wait. The continuation handles Promise resolution, cancellation and delivery turns. Synchronous scenarios (`attempt-history.portable.test.ts`) exercise the history directly.

### Repetition pacing

[Pace](../../packages/policies/src/pace.ts) owns the call count, schedule traversal, limits and periodic yield decision. `next` returning undefined means stop. Once the caller commits to another call, `countNext` returning undefined means proceed immediately. A zero duration means yield to timers. Pacing scenarios (`pace.portable.test.ts`) run without a timer service.

PromisePace (`promise-pace.ts`) performs the requested sleep and forwards the interruption signal. Retry, repeat and poll use it. The deferred loop and the full retry policy continue sharing the same `advance` contract, which matters for [mixed package versions](../adr/0022-share-internals-through-an-unsupported-entry-point.md).

### Quiescence

[Quiescence](../../packages/execution/src/quiescence.ts) records a one-way transition and synchronously notifies attached waits. A caller can detach without cancelling work. Registrations after completion receive immediate notification. The [operation](../../packages/execution/src/launch.ts) still determines when settlement and root cleanup have both finished, preserving the distinction between [settlement and quiescence](../adr/0008-separate-operation-outcome-from-attempt-settlement.md).

PromiseQuiescence (`promise-quiescence.ts`) creates the shared Promise on demand, resolves it before timed waits, and checks elapsed time even when a timer runs late. [Portable scenarios](../../packages/execution/tests/quiescence.portable.test.ts) cover synchronous notification, concurrent wait expiry and Promise ordering.

## Remaining decisions

Policy invocation, interruption races, resource cleanup and the public execution handle still depend on Promise behavior. These extractions keep the existing package layout and leave the choice of a general execution protocol open.
