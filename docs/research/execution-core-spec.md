# Extract an execution-independent core from the Promise kernel

**Archived proposal.** We paused this exploration before implementing scope ownership. The requirements below describe how we would evaluate the proposal if revisited. They carry no roadmap commitment. See [the research findings](effect.md#why-we-paused).

Proposed follow-up to [Phase 3, tasks 19–29](../phase-3.md) and [Phase 4, tasks 30–37](../phase-4.md) in [M1](../roadmap.md). The [original execution kernel issue](https://github.com/jtmthf/resilience/issues/30) is complete.

## Problem statement

A payment times out while the dependency is still processing it. The caller needs an answer now. The operation still needs its connection, a second submission may be unsafe, and a parent scope may be waiting to release shared resources. Those decisions must agree whether the caller uses a Promise, a fiber or another execution model.

Today the Promise kernel implements those rules alongside timers, continuation delivery and cleanup. Another execution model must either cross a Promise interface or reconstruct rules that are easy to get wrong under cancellation. The prototypes found a concrete failure. Retrying an entire guarded operation created fresh history and submitted an uncertain write twice.

## Solution

Extract the decisions from the existing kernel incrementally. Keep the Promise SDK as the first consumer and behavioral reference. The same synchronous rules must be usable by a second consumer without running a Promise pipeline. The scope of this spec is single-result logical operations.

Execution scope ownership was the next proposed experiment. Earlier local experiments with attempt history, repetition pacing and quiescence are candidates for review against this spec. They have not shipped. No particular class hierarchy, package split or public adapter protocol is assumed.

## User stories

1. As an SDK user, I want my existing policies, custom continuations and handles to retain their types and observable behavior when I upgrade.
2. As a dependency client author, I want every physical invocation checked against the same history, even when multiple policies request work concurrently.
3. As a caller, I want a deadline to settle my operation promptly even when work ignores cancellation.
4. As a parent operation, I want to stop accepting children when my scope closes and keep tracking the children I already own.
5. As a resource owner, I want cleanup delayed until the last dependent finishes so another caller cannot reuse a resource still in use.
6. As an operator, I want cleanup failures reported separately so a successful write cannot turn into a retry.
7. As a caller waiting for quiescence, I want my wait to expire independently of other callers and of the operation.
8. As a policy author, I want immediate retries to avoid needless asynchronous turns while allowing host timers to interrupt long loops.
9. As an integration author, I want to supply native scheduling, interruption and completion evidence while reusing the SDK's safety and ownership decisions.
10. As a maintainer, I want a fast first attempt to avoid paying for tracking and observation that the caller never uses.

## Proposed design

### Division of responsibility

| Concern                   | Synchronous core                                                                                                              | Execution adapter                                                                          |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Attempt history           | Check eligibility and reserve atomically. Track invocation, withdrawal, completion evidence and abandoned results.            | Invoke work, observe actual completion and deliver the result.                             |
| Repetition pacing         | Traverse the schedule, count calls and decide whether to proceed immediately, yield or delay.                                 | Read the runtime clock, sleep and interrupt the wait.                                      |
| Execution scope           | Decide whether a child can attach, which work remains owned and when cleanup may advance.                                     | Start or interrupt work, invoke cleanup and report completion or failure back to the core. |
| Settlement and quiescence | Preserve the first terminal decision. Determine when all tracked work and cleanup have ended. Notify interested callers once. | Resolve caller-visible results, manage timed waits and preserve native delivery order.     |

Extracted decisions run without awaiting work, installing timers or requiring a Promise or fiber runtime. An adapter may supply time readings and synchronous notifications. Commit each transition before notifying code that can re-enter it. Keep one authority for each rule across the deferred and full execution paths. Preserve [lazy operation creation](../adr/0020-create-an-operation-when-something-needs-it.md) and the existing Promise microtask ordering.

### Execution scope ownership

An execution scope owns attached children, in-flight work, pending interruption handlers and registered cleanup. Closing a scope ends admission and requests cancellation of unfinished descendants. It does not prove that they stopped. An attached child remains owned through its quiescence, including its asynchronous cleanup. A child has its own logical operation, attempt history and semantics. A retry starts a fresh attempt scope.

The core must decide when cleanup becomes eligible, including the case where the last dependent finishes before the owner returns. The root must also wait for settlement. Release descendants before ancestors and process cleanup in reverse registration order within each scope. Claim each cleanup action once before handing it to the adapter. Continue after failure and preserve the original outcome. A scope with unfinished work may remain non-quiescent indefinitely.

Keep physical work counts distinct from cleanup readiness. Zero outstanding physical attempts alone cannot establish quiescence. Preserve existing cancellation direction, reason identity, diagnostics and lifecycle event ordering. See [ADR 0008](../adr/0008-separate-operation-outcome-from-attempt-settlement.md), [ADR 0009](../adr/0009-separate-cleanup-failures-from-execution-outcomes.md) and [ADR 0023](../adr/0023-preserve-ownership-after-cancellation.md).

### Unresolved API question

One sketch paired each `attach()` with a later `finished()` and used `returned()` and `settled()` to signal closure and root settlement. We considered a readiness callback and a return value that tells the adapter to release resources. Neither sketch showed how to guarantee that an interrupted adapter still reports each completion exactly once. A missed completion could retain resources forever. A duplicate could release them while another child still needs them. Any future proposal should demonstrate that case before generalizing the interface.

### Other required invariants

- A repeated invocation must never rely solely on an earlier eligibility check. Reserve immediately before starting work, including custom and concurrent continuations. Preserve the four denial reasons, idempotency key rules, completion certainty and [announced attempt numbering](../adr/0011-start-an-attempt-when-it-is-announced.md).
- Keep the complete retry loop within one logical operation. A separate execution has fresh history. An adapter must identify work that can outlive its native interruption and supply a reliable completion signal to claim overlap or lifetime guarantees.
- Preserve the first successful abandoned result or, absent success, the last result in the wait's snapshot. A late result cannot bypass a policy that can transform or supply values, or replace a settled outcome.
- At deadline equality, expiry wins over a newly observed completion even if the timer is late. Earlier terminal decisions stand. Expiring a quiescence wait only detaches that wait.
- Preserve all supported public imports and declarations. Respect [mixed package versions](../adr/0022-share-internals-through-an-unsupported-entry-point.md). Keep third-party runtime dependencies outside the [portable core](../adr/0015-bound-core-to-portable-execution.md).

## Testing decisions and acceptance criteria

Use existing portable execution and policy suites through public pipelines and handles as the primary behavioral check. Use synchronous scenarios for decisions that cannot be isolated through the public interface. Assert observed decisions, call counts, release order and outcomes. Avoid assertions about private counters, storage layouts or class names.

### Execution scope acceptance scenarios

| Scenario                                                             | Required observation                                                                                                   |
| -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Parent returns with an attached child that ignores cancellation      | Parent settles. The child receives cancellation. Parent cleanup and quiescence wait for child completion and cleanup.  |
| Child finishes before parent returns                                 | Parent resources stay available until the parent returns and settlement permits release.                               |
| Child work ends while its asynchronous cleanup is pending            | Outstanding work can reach zero. Parent cleanup still cannot start.                                                    |
| Parent cancellation and last child completion race in either order   | Each cleanup runs once. No new child is admitted after closure. The first terminal outcome stands.                     |
| An interruption handler is still running                             | Disposal waits for the handler. Cancellation never releases resources by itself.                                       |
| Two resources are acquired and the later disposal fails              | The later resource is disposed first, the failure is reported, the earlier disposal runs and the outcome is unchanged. |
| A cleanup callback re-enters cancellation or attempts to attach work | No duplicate release, reopened admission or second quiescence notification.                                            |
| A timed wait expires while a second waiter remains                   | The first returns false. The second can still succeed. No expired listener or timer remains attached.                  |
| An attempt times out while its write continues                       | No unsafe second submission. A late receipt is available only under the existing delivery rules.                       |

### Verification before accepting the extraction

- Exercise both orders of relevant races with controlled completions and virtual time. Compare deferred and full execution on equivalent workloads, including a handoff after earlier failures.
- Demonstrate that a second consumer can drive the **same extracted production decisions** for an uncertain write and resource release. A separate copy of the rules does not satisfy this check. A small synchronous driver is sufficient. A native Effect experiment may supply additional evidence.
- Run the workspace and compatibility checks. Compare allocation against the base and measure time on an idle host using the [benchmark conventions](../../fixtures/bench/README.md#comparing-revisions). Include first-call success, observed execution, nested scopes, retry after failure and cancellation with outstanding work. Investigate at least 5% more execution time, 10% lower contended throughput or 10% more allocation. Document confirmed regressions and their justification before accepting them.
- Verify bounded retention under many completed attempts and repeated expired waits against work that never finishes.

## Out of scope

Publishing an Effect package, designing a public reservation interface, replacing existing middleware with a general interpreter, changing the Promise developer experience, stream replay, coordination across processes and rewriting synchronization or admission. No guarantee extends to retries hidden inside a dependency or to independent executions of the same business request.

## Further notes

The [kernel map](execution-core.md) describes the local extraction work. The prototype branch `prototype/effect-execution` records the composition experiment at `9592563` and native integration at `8c920df`. Those results motivate sharing decisions while keeping adapter-specific execution. They do not establish performance parity or decide a future public interface.
