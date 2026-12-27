# Phase 3 — Execution kernel

**[Phase 3](https://github.com/jtmthf/resilience/issues/30) is complete.** Tasks 19–29 delivered an execution kernel in which arbitrary asynchronous work runs through a composable pipeline with correct context, cancellation, outcomes and lifecycle events.

## Execution and composition

Keep the execution contracts in one `@resiliencejs/execution` package built on time and cancellation. Basic execution requires no schedule or concrete policy. Pass context explicitly so the kernel works across the runtimes in [ADR 0002](adr/0002-portable-core.md).

Standalone execution and an empty pipeline provide the same context, lifecycle, cancellation and observation guarantees as a populated pipeline. Nest policies in declaration order, outermost first. Each policy can invoke the next layer zero, one or multiple times, including concurrently. A call counts as a physical attempt only once it [starts](adr/0011-start-an-attempt-when-it-is-announced.md), immediately before invoking the underlying work.

## Identity and context

Give each logical operation a unique opaque ID independent of tracing, an optional stable operation name and an optional explicit dependency identifier. Never infer dependency identity. Policies choose how to group operations.

Give each physical attempt a unique ID, its operation ID and a one-based number in start order, including concurrent attempts. Record the reason separately. Support `initial`, `retry`, `hedge` and custom attempt types.

Assign a separate identity to each policy invocation. A hedge refused by an inner limiter has a policy invocation history but consumes no physical attempt ID or number.

Policies receive an execution context. Underlying work receives an attempt context with guaranteed attempt information. Derive immutable contexts for local changes. Typed attribute keys compare by identity, and attributes remain private unless explicitly selected for observation. Context immutability does not freeze referenced values or services.

Supply time, randomness and ID generation through explicit runtime capabilities with production defaults and deterministic substitutes. Reuse existing contracts where appropriate.

## Ownership and lifetime

`pipeline.start(work)` returns an execution handle with `operationId`, `cancel(reason?)`, `outcome: Promise<Outcome<T>>` and `quiescence: Promise<void>`. Both `execute()` and `executeOutcome()` consume the same underlying execution mechanism and wait only for settlement.

Explicitly passing a parent creates a child logical operation with its own identity, attempts, semantics, dependency identity and outcome. Inherit applicable context, cancellation and deadline constraints. Execution without a parent creates an independent root.

Build execution scopes on cancellation scopes with additional responsibility for tracking child operations, in-flight attempts, owned resources and waiting for outstanding work. Revisit unpublished Phase 2 contracts where doing so improves the design.

Distinguish settlement from quiescence. Finalizing the caller's outcome does not establish that tracked work has stopped or that its resources can be released.

Callers explicitly await child operations, individually or together. When the parent's work returns or throws, close its scope to new work and request cancellation of unfinished attached children. Do not delay parent settlement to join them. Continue tracking outstanding work until quiescence. Independent background work requires a separate root.

Each physical attempt owns a separate execution scope beneath the logical operation. Close that scope when its work returns or throws so a retry does not inherit unfinished children. Cancellation flows down the scope tree only. Policies may add intermediate scopes to narrow deadlines, isolate cancellation or own resources without creating operation identities or consuming attempt numbers.

## Cancellation and deadlines

An already cancelled submission still starts and settles a logical operation with zero attempts. Skip policies and underlying work. Preserve externally supplied cancellation reasons by identity, including non-errors, and throw the original reason from `execute()`.

Enforce every finite deadline in the kernel, even without a timeout policy. Check monotonic time before accepting completion. At or beyond the deadline, timeout wins even if the timer callback is late, unless cancellation or settlement already won. The first terminal decision stands. Record each attempt's actual eventual result independently, even when a cancelled operation's work succeeds.

## Resource cleanup

Allow scopes to own synchronous and asynchronous disposables and deferred cleanup callbacks. Use the [standard disposal protocols](adr/0006-launch-capability-baseline.md). Separate cancellation callbacks that interrupt work from disposal. Retain resources until work that needs them finishes, release child resources before parent resources and dispose in reverse acquisition order within each scope.

Continue after individual cleanup failures. Report them through diagnostics and lifecycle events without changing the execution outcome or triggering retries. Expose outstanding work and allow bounded waits for quiescence. If work never stops, the wait can expire without the scope reaching quiescence or releasing resources still in use.

## Outcomes and safety

`execute()` returns `Promise<T>` and throws on unsuccessful execution. `executeOutcome()` returns `Promise<Outcome<T>>`. Policies exchange the discriminated union `Outcome<T>` throughout the pipeline. Capture application exceptions as failures and rethrow the original value at the throwing boundary.

Preserve any normally returned or fulfilled value as a success by default. For example, a payment provider's business refusal can be a successful response. Applications can supply an explicit classifier to interpret values differently. A caller's `Result<T, E>` remains intact inside `Outcome<Result<T, E>>`. The kernel supplies no general-purpose Result type.

Each logical operation has one identity and one caller-visible outcome. Track each physical attempt separately, including [attempts that outlive the caller's wait](adr/0008-separate-operation-outcome-from-attempt-settlement.md). Success, failure, timeout, cancellation and rejection describe the outcome. Unknown completion can accompany several of these.

Treat undeclared operations as non-idempotent for safety. Keep declared operation semantics separate from the decision to repeat work. Never infer repeatability from names, return types or failure categories.

## Errors and cancellation source

Keep the five outcome kinds exhaustive. Represent specific policy refusals through rejection errors and metadata. Give library errors a common `ResilienceError` base and stable codes. Preserve existing cancellation package codes and allow policy packages to specialize `RejectionError`.

Every public resilience error, including existing cancellation errors, exposes a static `.is(value: unknown)` type guard. Validate stable structural identifiers across installed package copies and respect the hierarchy. A circuit-open error matches its own guard, `RejectionError.is` and `ResilienceError.is`. Omit duplicate standalone guards. Error identification cannot establish cancellation source.

Revise cancellation scopes to record the winning source alongside the original reason. Distinguish explicit cancellation, external signals, deadline enforcement and disposal. Propagate that source to descendants. Only actual deadline enforcement produces a timeout. An external abort carrying a `DeadlineExceededError` is still cancellation.

## Classification

Synchronous classifiers inspect an outcome and execution context without I/O and return partial answers. Apply classifiers in explicit priority order. The first defined answer wins independently for each dimension. Explicit `unknown` is an answer. Fill omissions with conservative defaults. If a classifier throws, preserve the outcome, report a diagnostic and use conservative defaults for unresolved dimensions.

| Dimension            | Values                                                                                                   |
| -------------------- | -------------------------------------------------------------------------------------------------------- |
| Retryability         | `retryable`, `non-retryable`, `unknown`                                                                  |
| Health impact        | `healthy`, `unhealthy`, `neutral`, `unknown`                                                             |
| Failure category     | `transient`, `permanent`, `overload`, `timeout`, `cancelled`, `rejected`, `unknown` or a custom category |
| Completion certainty | `completed`, `not-completed`, `unknown`                                                                  |

Successful values need no failure category. An HTTP 503 can remain a successful return value while a classifier reports overload, unhealthy impact and retryability. Retryability alone cannot authorize repetition.

Completion certainty concerns the intended effect. Ordinary success defaults to `completed`. A successful value classified as a failure defaults to `unknown` unless independent evidence establishes the effect. Default pre-invocation rejection, timeout or cancellation to `not-completed`, and failure, timeout or cancellation after invocation to `unknown`. Retain uncertainty from earlier attempts until stronger evidence resolves it.

Classify physical attempts and logical operations independently. Policies can inspect classified downstream outcomes. Reuse classification when both the outcome and relevant context are unchanged. A cached or fallback success cannot erase prior physical failures or establish dependency recovery.

## Repetition safety

Represent semantics as a discriminated union with `read-only`, `idempotent`, `keyed-idempotent` and `non-idempotent` variants. Only keyed idempotency requires a nonempty string key. The application generates, persists and transmits the key and guarantees that the dependency honors it for the same intended effect. Expose it through context and preserve it across attempts. Never substitute an operation ID. Child operations declare their own semantics and keys independently.

| Semantics        | Sequential repetition                                                                             | Overlapping attempts                                  |
| ---------------- | ------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| Read-only        | Allowed                                                                                           | Allowed by default                                    |
| Idempotent       | Allowed                                                                                           | Requires explicit concurrency safety                  |
| Keyed-idempotent | Allowed with the same key                                                                         | Requires the same key and explicit concurrency safety |
| Non-idempotent   | Only with reliable evidence of no prior effect and no outstanding attempt capable of producing it | Prohibited                                            |

Determine overlap from outstanding physical work, including attempts whose callers timed out. Unknown retryability prevents automatic retries by default. A policy can opt into retrying unknown failures within the safety rules.

Eligibility is immediate. A policy can explicitly wait for outstanding attempts under cancellation and deadline constraints, inspect their actual outcomes and accept a late success while the logical operation remains active. Once it settles, later results are observational only.

Expose a standalone eligibility check with reasons for denial, including unknown completion, prior completion and unsafe overlap. Policies can check before requesting another attempt and return the original outcome. The kernel [rechecks every invocation](adr/0010-enforce-repetition-safety-at-invocation.md). Denial returns a rejection with `UnsafeRepetitionError`, the safety reason and relevant prior outcome when available. It creates no attempt.

## Policy contract

Use a structural asynchronous wrapper over an execution context and a continuation, with a `definePolicy` factory. Require a descriptive name and allow an optional instance identifier. The kernel derives downstream contexts and manages scopes. A continuation accepts optional overrides for narrower deadlines, cancellation signals, invocation intent and attributes while preserving protected fields. Close it when its policy invocation settles. Later calls must fail without starting work. Track and cancel any unfinished work.

Returning a winning outcome closes the policy scope and requests cancellation of unfinished downstream work, including losing hedges. Policies can request cancellation earlier. Retain resources needed by losing attempts until their work finishes.

Policies can supply synthetic successes, including cache hits with zero attempts. Preserve outcome origin for observers and classifiers. Limit public outcome constructors to `success`, `failure` and `rejected`. Policies may propagate existing timeout and cancellation outcomes or trigger enforcement through scopes. Only the kernel establishes cancellation provenance and attempt counts.

Convert unexpected policy exceptions into failure outcomes with policy provenance and the original thrown value. Report a diagnostic and default to non-retryable and neutral for dependency health.

## Composition and state

Use variadic `compose(...policies)` with tuple inference. Support `compose()` and immutable outer and inner composition. Nesting a pipeline is equivalent to inserting its policies in place, while calling its execution entry point starts a distinct logical operation. Keep type-preserving policies generic across result types and support typed transformations separately. A fallback returning null can widen an inferred `User` to `User | null`.

Reuse policy instances across concurrent executions and pipelines. Preserve every position, including repeated instances. Persistent state belongs to the instance, typed mutable operation storage belongs to one logical operation, and local variables belong to one invocation. Keep storage separate from immutable attributes. Nested acquisition of the same concurrency limiter can deadlock.

## Observation

Lifecycle observers cannot control execution. Isolate observer failures from outcomes and never require observer acknowledgement to proceed. Components that need to delay, reject, retry or change work participate as policies.

Use a discriminated union of immutable events. Reserve the following names for kernel events. Policies can emit their own typed, namespaced events with kernel-supplied correlation metadata.

| Subject           | Events                                                          |
| ----------------- | --------------------------------------------------------------- |
| Logical operation | `operation.started`, `operation.settled`, `operation.quiescent` |
| Physical attempt  | `attempt.started`, `attempt.settled`                            |
| Policy invocation | `policy.entered`, `policy.exited`                               |
| Other             | `scope.cancelled`, `repetition.denied`, `cleanup.failed`        |

Include operation ID, monotonic timestamp and a strictly increasing sequence number per logical operation, even when timestamps tie. Include parent operation ID, operation name, dependency and attempt or policy identities when applicable. Capture a wall-clock anchor at observed operation start. Additional wall-clock readings are opt-in. Avoid retaining mutable contexts.

Settlement events summarize outcome kind, classification and duration. Omit application values, messages, stacks, attributes and idempotency keys unless explicitly selected. Emit `attempt.settled` exactly once for every started attempt, when its physical work settles or when cancellation during `attempt.started` prevents that work. Mark it late if the logical operation has already settled. Ending a wait alone never settles a physical attempt.

Emit `scope.cancelled` once for each operation, policy or attempt scope that is cancelled while still running, descendants first, with the scope's identity and the cancellation source. Scopes that end normally or never opened emit nothing. Omit the reason, which is application data.

Combine runtime, pipeline and execution observers deterministically. Support synchronous `onEvent` delivery and optional event filters that narrow the callback type. Check interest before constructing payloads. Without observers, skip event allocation, event-only clock reads and projections. Avoid unused diagnostic payloads.

Commit each state transition before publishing its event. Queue reentrant emissions until every interested observer has received the current event. Synchronous observers consume execution time and can indirectly trigger external cancellation. Recheck cancellation before subsequent work.

Contain each observer's exceptions and handle rejected promises without awaiting them. Report failures through an independent diagnostics handler and contain its own failures without recursion. Supply a deterministic recording observer in `@resiliencejs/execution/testing`. Defer production telemetry adapters.

## Acceptance checks

Use representative test policies, virtual time and a recording observer for portable examples. Keep production resilience policies for later phases.

| Task                   | Observable check                                                                                                                                              |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 19. Context            | Concurrent branches share runtime services while derived attributes stay isolated. A child cannot extend its parent's deadline.                               |
| 20. Logical lifecycle  | Pre-cancellation starts and settles once with zero attempts. A timed-out handle reports its outcome while quiescence remains pending.                         |
| 21. Physical lifecycle | A refused hedge consumes no ordinal. A losing hedge that ignores cancellation reports its actual result exactly once after settlement.                        |
| 22. Outcomes           | Exercise all five kinds through both consumption APIs. Preserve thrown values and successful business refusals.                                               |
| 23. Errors             | Guards recognize compatible errors across package copies. An external abort carrying a deadline error remains cancellation.                                   |
| 24. Classification     | A returned HTTP 503 classified as overload retains its value and defaults to unknown completion. A fallback leaves prior dependency failures intact.          |
| 25. Semantics          | Race two repetition requests. Prevent unsafe overlap and allow a waiting policy to accept a late payment success without resubmitting.                        |
| 26. Scopes             | Cancel unfinished children on return. Release child resources first, continue after disposal failure and preserve the original outcome.                       |
| 27. Policies           | Exercise short-circuiting, deadline narrowing and sequential and concurrent calls. A saved continuation cannot start work after its owner returns.            |
| 28. Composition        | Verify empty and nested order, shared instance state and isolated invocation state. Check exact inferred fallback types and reject incompatible compositions. |
| 29. Events             | Trigger cancellation during event delivery. Verify consistent ordering, default redaction, observer failure isolation and final quiescence after cleanup.     |
