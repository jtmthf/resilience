# Where Effect and Resilience fit together

This comparison uses [Effect 4.2.3](https://registry.npmjs.org/effect/4.2.3), the [npm latest tag](https://registry.npmjs.org/-/package/effect/dist-tags) when checked.

For a read that needs backoff and a timeout, the libraries compete. Keep an existing Effect program in Effect. For a Promise client shared across applications, [Resilience](../../README.md) can own the policy without asking its callers to adopt a fiber runtime. The strongest reason to combine them is a write where a transient error tells us little about whether the first attempt took effect.

## Why we paused

The experiments showed that Promise and Effect callers can share repetition decisions. They left a more important question unanswered. Which application needs enough of the kernel in a second runtime to justify changing the existing library? We paused before extracting scope ownership. The Promise kernel remains the reference implementation. There is no planned adapter API or package split.

The strongest counterexample involved a write with an uncertain outcome. Retrying the entire guarded operation created fresh history and allowed a second submission. Putting the retry loop inside one operation let every physical attempt consult the same history. Even then, a fiber can exit while its transport continues working. An integration needs evidence from the transport to know when overlap ends.

Revisit this if a concrete application cannot meet its requirements using the existing SDK or a documented integration. Start by reproducing that gap. Compare the smallest integration with the current Promise path for safety, cancellation, resource lifetime and cost before proposing changes to the kernel.

## Reproducing the experiments

The local branch `prototype/effect-execution` contains the code, run instructions and measurements under `fixtures/bench/prototype/`. Each revision records a different question.

| Revision  | Question                                                          | Notes and measurements                     |
| --------- | ----------------------------------------------------------------- | ------------------------------------------ |
| `1ed2b11` | Can both runtimes drive synchronous retry decisions?              | `README.md`, `RESULTS.md`                  |
| `9592563` | What does arbitrary policy nesting with shared reservations cost? | `COMPOSITION.md`, `COMPOSITION-RESULTS.md` |
| `8c920df` | Can Effect own composition while Resilience guards attempts?      | `NATIVE.md`, `NATIVE-RESULTS.md`           |

For example, run `git show 8c920df:fixtures/bench/prototype/NATIVE.md` to read the native experiment without switching branches. It used Effect 4.2.2. In that run the guard raised median single-call time from 0.90 to 1.89 µs and estimated allocation from 3,392 to 6,619 bytes per operation compared with bare Effect. The measurements describe the fixture. They cannot predict the cost of changing the production Promise path.

The [kernel walkthrough](execution-core.md) records the follow-up experiments. The [archived proposal](execution-core-spec.md) preserves the acceptance scenarios and open design questions.

## Original scope of the exploration

Keep Resilience useful on its own and explore what an application already built on Effect would gain. Test whether developers can use [primitives](../../GLOSSARY.md#language) independently of Resilience policies, both for safe repetition and for shared resource limits. Consider changes to primitive contracts alongside an optional adapter. A documented example is a successful outcome if it meets the workload's needs.

### What an integration must preserve

Evaluate two workloads separately. An Effect application consuming a Promise SDK should be able to interrupt the call and receive meaningful failures. An Effect developer composing policies around native work should keep typed failures, services, tracing, scopes, interruption and control of time.

Both callers should be able to share one dependency's capacity. If a database permits 20 concurrent queries, the combined limit is 20. [Cancelling a caller cannot free capacity](../adr/0023-preserve-ownership-after-cancellation.md) while its query continues. Offer only guarantees an integration can enforce, including when callers stop waiting.

### Architecture to test

Treat Promise and Effect as peer execution adapters in the experiment. Preserve the existing Promise API, including its default ergonomics and observable behavior. Share built-in policy definitions wherever they have equivalent meaning. Let each adapter expose idiomatic composition and execution.

[Schedules already separate decisions from waiting](../adr/0004-separate-scheduling-from-execution.md). Start by testing whether synchronous state transitions can similarly govern attempt reservations, completion evidence and resource ownership while each adapter runs the work. Evaluate this across the SDK, starting with retry, timeout and semaphore acquisition. This is a hypothesis to validate before committing to a migration.

Start with single-result work. Check the design against Observables and Callbags before fixing the boundary. A [logical operation](../../GLOSSARY.md#execution) has one caller-visible outcome, but a stream may have delivered values before it fails. [Resubscribing can duplicate those values](https://reactivex.io/documentation/operators/retry.html).

### Adapter contract for the experiment

Keep the shared kernel entirely synchronous. Each adapter supplies monotonic time, runs work, waits, requests interruption and delivers results. The kernel decides deadline precedence, reserves attempts and records ownership transfers. Distinguish [settlement from quiescence](../../GLOSSARY.md#execution). If the adapter cannot observe when work ends, it cannot infer termination from cancellation.

Keep the protocol internal while testing whether two adapters can implement it independently. Run the same scenarios against both, alongside tests of native behavior.

| Scenario                                                  | Required observation                                   |
| --------------------------------------------------------- | ------------------------------------------------------ |
| A deadline expires during backoff                         | No further attempt starts.                             |
| Completion arrives at the deadline before the timer fires | [Timeout wins](../phase-3.md), even with a late timer. |
| Interrupted work continues                                | The caller can finish while the work remains tracked.  |
| Concurrent callers request an unsafe overlap              | The kernel prevents the second invocation.             |
| A waiter is interrupted before taking ownership           | The grant returns to the semaphore.                    |
| An owner is interrupted while work continues              | The permit remains held until release or disposal.     |

For the Promise adapter, [ownership still transfers at acquisition fulfillment](../adr/0023-preserve-ownership-after-cancellation.md), even if the caller has yet to resume.

### Policy composition to compare

Mix [portable and native policies](../../GLOSSARY.md#language) within one logical operation. A portable deadline around a native fallback and a portable retry should share one attempt history, deadline and lifecycle event sequence. Preserve native error information while sharing classification rules.

Allow synchronous application callbacks in portable definitions. Serialization is optional. Add control flow as real policies require it, including dynamic branches and overlapping attempts. Aim to give custom policies the same capabilities as built-ins while the kernel retains exclusive responsibility for [safe invocation](../adr/0010-enforce-repetition-safety-at-invocation.md).

Compare two implementations on identical workloads. In one, the synchronous kernel manages policy nesting, continuations and outcome propagation. In the other, each adapter composes policies natively using shared primitives. The choice remains open.

### Prototype comparison

Use runnable TypeScript and real Effect fibers. Compare the current Promise implementation with three candidates on the same workloads.

| Candidate | Composition               | Policy authoring           |
| --------- | ------------------------- | -------------------------- |
| A         | Shared synchronous kernel | Explicit state machines    |
| B         | Same kernel as A          | Synchronous generators     |
| C         | Native to each adapter    | Shared decision primitives |

Use resilience-specific operations and pass dependencies explicitly. Check that a fallback supplying `null` widens the success type while preserving the remaining typed errors and service requirements. Compare how a custom policy is written and how much logic each adapter duplicates.

Measure generator cost directly by comparing B with A under the same adapter, with identical decisions and work. Compare complete Promise paths against the existing implementation. Measure immediate success, retries, cancellation and concurrent acquisition separately. Include both a single policy and a nested pipeline to expose any cost per layer.

Follow the [benchmark conventions](../../fixtures/bench/README.md). Verify results and invocation counts before timing. Use the same machine and Node version, isolate cases in separate processes and vary their order. Report median and range over three rounds, with allocated bytes per operation measured separately. Distinguish throughput under concurrency from single-call latency. Set acceptable thresholds from measurements before deciding on migration.

Apply the repository's [investigation thresholds](../../fixtures/bench/README.md#comparing-revisions) to like-for-like measurements. Investigate a 5% increase in execution time, a 10% decrease in contended throughput or a 10% increase in allocation. Repeat flagged pairs twice, reversing order, and report the median of the three paired ratios. A trigger calls for investigation before choosing an implementation.

### Prototype findings

See the runnable comparison in `fixtures/bench/prototype/README.md` on the local branch `prototype/effect-execution`. The experiment used the benchmark fixture's Effect 4.2.2. A shared synchronous retry driver worked with both Promise and native Effect execution for a fixed policy order. The generator allocated more than the explicit state machine in every paired workload. Even the leanest prototype allocated about 1,600 bytes on immediate Promise success under retry alone, against 881 for the current SDK. Keep the existing Promise implementation while investigating lazy allocation.

An interrupted fiber left the shared permit held until the transport finished because cleanup was attached to the transport itself. An adapter needs that completion signal to protect capacity.

The follow-up in `fixtures/bench/prototype/COMPOSITION.md` matched the SDK's value and invocation count for 720 policy orders on an immediately failing dependency. Both adapters checked repetition at invocation, including custom and parallel continuations. The prototype still requires explicit registration for work that outlives a fiber. The general Promise interpreter allocated about 5.5 times as much as core for a successful first call under retry alone. Explore an independently usable reservation primitive before choosing a shared interpreter. General result transformations and stream resumption remain open.

The native experiment in `fixtures/bench/prototype/NATIVE.md` shares a synchronous attempt history with the earlier interpreters. Effect controls scheduling, timeout and interruption. On the simulated ambiguous write, placing retry inside the guard made one submission. Retrying the entire guard made two because the second evaluation created a fresh history. A safe public interface needs to make that lifetime explicit. Relative to bare Effect the guard added about 1 µs and 3.2 KB on immediate retry success.

## What overlaps

- [Effect.retry](https://github.com/Effect-TS/effect/blob/effect@4.2.3/packages/effect/src/Effect.ts#L8050-L8119) handles typed failures and supports predicates and schedules. A defect prevents retry. `Schedule.recurs(2)` allows two retries after the first call, matching the **call count** of [Resilience's default retry](../../packages/core/README.md#retry-an-http-request). Effect also offers [exponential delays and jitter](https://github.com/Effect-TS/effect/blob/effect@4.2.3/packages/effect/src/Schedule.ts#L1065-L1503).
- [Effect.repeat](https://github.com/Effect-TS/effect/blob/effect@4.2.3/packages/effect/src/Effect.ts#L16423-L16549) can test successful values. A fulfilled HTTP 503 can drive repetition there, or the application can turn it into a typed failure for retry. Resilience can [classify the response directly](../../packages/core/README.md#http-error-responses).
- [Effect.timeout](https://github.com/Effect-TS/effect/blob/effect@4.2.3/packages/effect/src/Effect.ts#L9301-L9327) interrupts the source fiber and waits for its finalizers. A Promise that ignores cancellation can still run. [Resilience](../developer-guide.md#decide-whether-another-call-is-safe) can return a timeout while tracking outstanding work, suppress unsafe overlap or wait for a late result.

Consider the [payment example](../../fixtures/compat/tests/outstanding-example.ts). The attempt times out at five seconds and the receipt arrives at eight, within the overall 30-second deadline. Waiting for the first submission can recover that receipt. Retrying a timeout error alone could submit a second payment. Neither fiber termination nor an abort request proves that the merchant did nothing.

## Where the overlap grows

Effect also has [queues](https://effect.website/docs/v4/api/effect/Queue) and [semaphores](https://effect.website/docs/v4/api/effect/Semaphore). A team already using those primitives has little reason to switch for a concurrency cap alone. The [Resilience roadmap](../roadmap.md) proposes shared retry budgets and named resources per dependency. A useful future test would be whether one downstream limit can serve both Promise and Effect callers without separate accounting.

## Integration choices

**Effect owns the loop.** Use [the `while` option](https://github.com/Effect-TS/effect/blob/effect@4.2.3/packages/effect/src/Effect.ts#L8050-L8059) to combine a transient-error test with `checkRepetition({ semantics, attempts }).eligible` from [`@resiliencejs/execution`](../../packages/execution/src/index.ts). The predicate can itself be an Effect. Keep [evidence for every physical attempt](../../packages/execution/src/repetition.ts) per logical operation. Record each submission as outstanding until the underlying work settles, then update its completion certainty and record the actual key used. A lost response can leave completion unknown even after settlement. The check returns a decision immediately. The application must arrange any waiting, late-result handling and evidence updates itself.

A predicate alone cannot provide the [kernel's invocation guarantee](../adr/0010-enforce-repetition-safety-at-invocation.md). Two callers could both observe eligibility before either records a new attempt. To provide the same guarantee, check eligibility and reserve the attempt together immediately before invocation.

Effect's unstable [Activity.idempotencyKey](https://effect.website/docs/v4/api/effect/workflow/Activity) can supply a deterministic key from the workflow execution ID and a name. Use a distinct name per logical payment and leave `includeAttempt` off across retries of that payment. [Keyed idempotency](../developer-guide.md#decide-whether-another-call-is-safe) still requires sending that key and a merchant that deduplicates it. Concurrent submissions need an explicit overlap guarantee.

**Resilience owns a Promise client.** Wrap the whole call in [Effect.tryPromise](https://github.com/Effect-TS/effect/blob/effect@4.2.3/packages/effect/src/internal/effect.ts#L1250-L1335). Pass its interruption signal to `pipeline.execute` and the [attempt signal](../../packages/core/README.md#retry-an-http-request) to the transport. Map expected rejections to domain errors and handle unexpected exceptions separately. Avoid an outer retry of the same call. [Nested retry limits multiply](../developer-guide.md#count-the-calls-at-the-dependency), and each new execution starts with fresh evidence.

**Resilience runs an Effect per attempt.** Defer a general adapter. [Effect.runPromiseExitWith](https://github.com/Effect-TS/effect/blob/effect@4.2.3/packages/effect/src/internal/effect.ts#L5878-L5988) accepts a service context and an abort signal, but resolves even a failed exit as a value. A naïve pipeline would count it as success. An adapter must preserve typed failures, defects and interruption, and distinguish fiber exit from transport settlement. Losing that distinction would undermine the main reason to use Resilience here.
