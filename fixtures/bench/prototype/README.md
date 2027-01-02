# Throwaway prototype · Promise and Effect execution

See [native Effect with a shared reservation primitive](NATIVE.md) for the latest experiment.

For the follow-up experiment, see [arbitrary policy composition and repetition safety](COMPOSITION.md).

Can one synchronous policy definition run in two execution models, and how much does a generator cost? This experiment lives on `prototype/effect-execution`, based on `aa0d21e`. It uses the benchmark fixture's locked Effect 4.2.2. It changes no published package.

From the root of an installed workspace, run the demo with one command.

```sh
pnpm exec turbo run build --filter=@resiliencejs/core && node fixtures/bench/prototype/demo.ts
```

To check inference or repeat the measurements on an idle machine, run the following from this directory.

```sh
pnpm exec tsc -p .
node bench.ts > local.jsonl
node report.ts local.jsonl
```

Pass one or more workload names to `bench.ts` to narrow the run. [Results](RESULTS.md) and [raw samples](samples.jsonl) use Node 26.15.1 on macOS arm64. Each line records path, workload, microseconds per operation and estimated bytes allocated per operation.

## What differs

[The kernel](kernel.ts) accepts a fixed plan for an overall deadline around a retry loop with a fresh timeout per attempt. Every run starts with a new clock reading. A and B consume the same replies and yield the same requests. Neither awaits anything.

- **A** tracks remaining calls, the wait state and a nested timeout frame explicitly.
- **B** uses a synchronous generator and delegates to a timeout generator for each timed invocation.
- **C** puts the loop in each [adapter](adapters.ts). It shares bounds and retry decisions. Its two implementations duplicate the branches for waiting, retrying and finishing.

The Effect adapter uses its clock and native timeout, sleep and error channel. All three Effect cases use Effect.gen to run the adapter. Only B adds a portable generator. The Promise adapter uses AbortSignal, timers and a race against expiry. The experiment only retries ordinary failures. Timeout is terminal. The comparison covers a fixed nesting order. It does not establish that arbitrary middleware, parallel branches or generator cleanup can be translated safely.

## What to watch in the demo

1. A catalog service fails three times. A native fallback recovers with null. TypeScript checks the remaining error, service and success types. A defect escapes after one call.
2. A fiber stops waiting while the transport continues. The transport owns a semaphore permit and an attempt reservation. Only its completion releases them. A Promise client waiting for the same permit can then proceed. This needs an observable completion signal at the transport boundary.
3. A 20 ms deadline interrupts a 100 ms backoff. An early timer initially admitted a second call. Both adapters now recheck monotonic time until the requested instant. A and B also receive a synthetic success exactly at the deadline.
4. A Promise client holds the sole permit while a queued Effect caller is interrupted. The waiter must never invoke work. The existing semaphore's run method keeps ownership transfer and cleanup together.
5. A simulated source delivers A and B, then fails. Retrying the operation duplicates both deliveries. An Observable or Callbag integration would need an explicit replay or resume contract.

The reservation in [the demo](demo.ts) is a single-operation overlap guard around tracked transport work. It does not implement completion certainty or key matching. A generic fiber exit cannot establish whether a remote write happened. The semaphore is the existing library primitive. The experiment exercises interoperability without extracting its asynchronous acquisition code.

## How to read the measurements

[The worker](measure.ts) checks results and call counts before measuring. The harness runs seven paths in separate processes, forward, reverse and forward, with a 256 MiB semi-space setting. It uses mitata for timing and a separate heap sampling pass in each process. Allocation estimates include adapter scaffolding. The machine was shared, so treat timing as exploratory.

- **single** succeeds immediately under retry alone.
- **pipeline** succeeds immediately under deadline, retry and timeout.
- **retry** rejects twice and succeeds on call three with zero backoff.
- **contended** runs 16 pipelines through two permits. The common outer queue uses the Promise semaphore API for every path.
- **cancel** interrupts pending work. Promise work observes an abort signal. Effect uses an interrupted never-ending fiber.

Compare B with A within the same adapter to isolate the authoring choice. The current SDK is a reference for cost, with richer classification, lifecycle tracking and safety checks than the candidates. A cheaper prototype path cannot establish a production speedup. The single and pipeline cases also differ in timer work, so the difference between those workloads cannot be attributed solely to nesting.

## Isolated decision cost

Run `node isolate.ts` here to repeat the synchronous comparison. [Driver samples](drivers.jsonl) record variant, scenario, nanoseconds per logical operation and estimated bytes per operation. The clock is fixed at zero. Both drivers consume identical, prebuilt replies, and the worker checks the final value and invocation count. No adapter, timer or fiber runs in this measurement. These numbers characterize these two implementations on this engine. They include the cost of the timeout frame in the nested cases.

## Verdict

Keep the synchronous attempt and time decisions. Use **A** for the next experiment in shared policy composition, with **C** as the lower-allocation alternative. Defer a public generator protocol and a rewrite of the Promise implementation.

| Isolated workload           | A median ns | B median ns | A median bytes | B median bytes |
| --------------------------- | ----------: | ----------: | -------------: | -------------: |
| Retry, immediate success    |          41 |         118 |            201 |            334 |
| Nested, immediate success   |          72 |         215 |            217 |            483 |
| Nested, third call succeeds |         138 |         587 |            442 |            979 |

B made the retry loop easy to read, but the extra suspension and delegation cost grew with the number of attempts. The three isolated workloads each crossed the repository's time and allocation investigation thresholds. Across full adapter paths B allocated 3.9% to 8.0% more than A by median paired ratio. Several timing deltas exceeded 5%, with large swings between rounds. The consistent allocation difference is better evidence than any one end-to-end timing.

C avoids the portable interpreter's step objects. It also puts deadline and cancellation handling in two loops that must stay consistent. A shared driver reduces that duplication. Neither approach removes the need to observe the transport's actual completion.

The most important regression is the common Promise case. Even C used about 1,600 bytes for immediate success under retry alone, versus 881 in core. Candidates eagerly allocate an AbortController and operation state. Before any migration, try lazy allocation, require the same safety guarantees and repeat on an idle host. Keep the existing Promise implementation as the reference.
