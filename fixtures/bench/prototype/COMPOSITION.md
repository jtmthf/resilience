# Can a custom policy safely repeat work?

Run the second experiment from an installed workspace root.

```sh
pnpm exec turbo run build --filter=@resiliencejs/core && node fixtures/bench/prototype/explore.ts
```

**Keep safety at physical invocation.** A retry predicate alone misses a custom continuation that calls downstream twice. Both adapters in this experiment run every physical call through the same synchronous reservation. A native wrapper, a custom portable policy, an inner retry and a parallel pair all see one history per execution.

## How to read the experiment

- [composition.ts](composition.ts) defines policy steps. [reservation.ts](reservation.ts) owns the history. A policy can finish immediately, request downstream work, insert another list of policies, request two branches together, sleep, or wait for outstanding work. The callback on a step decides what to do with its result. A fresh policy invocation owns its own local state.
- [composed-adapters.ts](composed-adapters.ts) interprets steps in Promise and Effect. Both accept native wrappers at any position. Only the adapter can reach the work. The adapter narrows each inherited time limit. Relative deadlines start with the logical operation, and timeouts restart on each entry.
- [explore.ts](explore.ts) exercises the rules, including a custom policy that deliberately ignores the first result and calls downstream again. The same Effect can run twice with fresh history. A captured native continuation cannot start a new call after its wrapper returns.

The comparisons use the same two retries, two fallbacks, deadline and timeout in all 720 orders. The dependency always fails promptly. Promise and Effect both matched the SDK on the final value and invocation count. This covers eight observed combinations of fallback value and call count. Separate cases make time expire during backoff, issue concurrent calls and deliver a result after timeout.

## Safety boundary

The [production decision function](../../../packages/execution/src/repetition.ts) evaluates imported evidence once. Each local attempt uses the declared key. Local evidence reduces to the strongest settled certainty and a count of live attempts. Check eligibility and increment that count together before announcing the call. On settlement, release the reservation once even if the completion source fires twice. Recheck on every new invocation.

| Prior evidence                                | What prevents a second call |
| --------------------------------------------- | --------------------------- |
| A different key could have had an effect      | Key mismatch                |
| A non-idempotent operation completed          | Prior completion            |
| A non-idempotent operation may have completed | Unknown completion          |
| Work remains active and overlap is unsafe     | Unsafe overlap              |

The demo checks 1,008 imported histories against the production rule and compares 474 transitions of the compact history with complete evidence. These comparisons validate how evidence reaches the existing rule. The behavioral scenarios independently check the expected denial reasons and the actual number of submissions.

A payment times out while the request continues. The waiting retry can recover a late receipt if every intervening policy preserves values. A fallback inside the retry prevents that shortcut. Reliable evidence that the write never happened permits another call. An outer deadline or cancellation ends the wait without revoking the transport's reservation.

## Limits

- External work must register its completion with `attempt.external()` before it can outlive the fiber. The demo's tracked transport illustrates this handoff. Ordinary native work uses its own lifetime. An unreported background task or a remote side effect cannot be discovered by the adapter. Applications must send the declared key and classify uncertain writes accurately.
- Imported evidence is a snapshot. Resolving an imported outstanding call requires a fresh snapshot. Only local attempts participate in waiting.
- All layers share one success type. The experiment uses explicit blocked outcomes to expose refusals. The production retry policy can preserve a prior outcome and emit suppression separately. This experiment compares repetition decisions. The public API remains unchanged.
- Arbitrary order applies to the supported steps. Parallel execution joins two branches. Detached fibers, speculative winner selection, general type transformations and stream replay remain outside this experiment.

## Cost and recommendation

Run these commands from this directory on an idle machine.

```sh
node bench.ts --composition single pipeline retry > local.jsonl
node report.ts local.jsonl
```

[Measurements](COMPOSITION-RESULTS.md) and [raw samples](composition.jsonl) compare X with the fixed A implementation and the existing Promise SDK. Each worker checks the answer and invocation count before measuring. The original A paths have fewer guarantees. The gap includes both composition and safety. These measurements cannot isolate either cost. Timings on this shared machine are exploratory.

A first pass allocated about 30 KB for a successful nested Promise pipeline. Replacing the cancellable sleep race with a timer cleared on exit, reusing the history view and creating listeners on demand brought that to 12.8 KB. Core used 12.5 KB on the same workload. With retry alone and a successful first call, X still allocated 4,818 bytes against 872 for core.

**Extract the reservation and completion rules first.** The experiment supports sharing the synchronous decisions and leaves a substantial cost for general interpretation. Keep the current Promise implementation. Evaluate a native Effect combinator backed by the same reservation primitive before committing to a public instruction set. The immediate-success path is the strongest reason to investigate lazy creation of history and cancellation state.
