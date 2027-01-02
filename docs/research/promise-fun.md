# Resilience and promise-fun

[Sindre Sorhus’s promise-fun catalog](https://github.com/sindresorhus/promise-fun#packages) lists 44 packages in its main group and five more for promise chains. It spans callback and event adapters, collection operations, throttling, mutual exclusion, memoization, polling, timing and debugging. Each entry names a task and links to an individual package. The examples below follow the upstream READMEs on the default branches. Published versions may differ.

## Choosing a helper

- **Share a concurrency limit across calls.** [p-limit](https://github.com/sindresorhus/p-limit#api) returns a callable from `const limit = pLimit(4)`. Pass work as `limit(load, id)` and inspect `activeCount` and `pendingCount` on the same function. For a single operation, `limitFunction(load, {concurrency: 4})` gives callers an ordinary `load(id)` signature.
- **Process a collection.** [p-map](https://github.com/sindresorhus/p-map#api) takes the collection directly in `pMap(ids, load, {concurrency: 4})`. For a slow consumer, `pMapIterable` streams results in input order by default. Its `backpressure` option bounds how far the producer can get ahead, including items still being processed.
- **Schedule incoming work.** [p-queue](https://github.com/sindresorhus/p-queue#api) combines concurrency with a cap on starts per interval. Callers can prioritize individual tasks with `queue.add(load, {priority: 2})` and wait for queue space with `await queue.onSizeLessThan(20)`. A task’s timeout starts when it begins running, so time spent waiting falls outside that budget.
- **Retry a failed call.** [p-retry](https://github.com/sindresorhus/p-retry#api) accepts `pRetry(load, {retries: 2})`. Separate hooks let callers observe failures (`onFailedAttempt`), decide whether to try again (`shouldRetry`) and decide whether a failure counts against the retry budget (`shouldConsumeRetry`). A rate limit response can leave the retry count intact while `maxRetryTime` still applies.
- **Limit the wait for a result.** [p-timeout](https://github.com/sindresorhus/p-timeout#api) wraps an existing promise in `pTimeout(load(), {milliseconds: 500})` and accepts a fallback function. It can call a promise’s optional `.cancel()` on timeout. For operations like `fetch`, the [README’s AbortSignal example](https://github.com/sindresorhus/p-timeout#abortsignal) shows how to pass the deadline to the underlying operation so it can stop work.

## Where Resilience fits

The comparison uses the public exports at `aa0d21e`. Availability here means implemented in this checkout. Counting exports would give a misleading comparison because [core](../../packages/core/src/index.ts) also exports types, errors and extension points.

| Developer goal                                | Closest catalog tools                                                                                                                                                                                  | Resilience today                                                                                                                                                                                                                      |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Retry a request within a time budget          | [p-retry](https://github.com/sindresorhus/p-retry), [p-timeout](https://github.com/sindresorhus/p-timeout)                                                                                             | [Compose](../../README.md#retry-a-read) a total deadline, retry and per-attempt timeout. Declare whether work may repeat.                                                                                                             |
| Wait for a condition or repeat work           | [p-wait-for](https://github.com/sindresorhus/p-wait-for), [p-whilst](https://github.com/sindresorhus/p-whilst)                                                                                         | [poll and repeat](../../packages/policies/README.md) integrate with schedules, cancellation and fallback.                                                                                                                             |
| Protect a shared resource                     | [p-limit](https://github.com/sindresorhus/p-limit), [p-mutex](https://github.com/sindresorhus/p-mutex)                                                                                                 | [Semaphore and Mutex](../../packages/sync/README.md#semaphores) support scoped calls. The sync package adds keyed coordination, weighted permits and resource pools.                                                                  |
| Share duplicate lookups                       | [p-memoize](https://github.com/sindresorhus/p-memoize)                                                                                                                                                 | [Singleflight](../../packages/sync/README.md#singleflight) shares in-flight work. A subsequent lookup after completion starts fresh.                                                                                                  |
| Schedule jobs under load                      | [p-queue](https://github.com/sindresorhus/p-queue), [p-throttle](https://github.com/sindresorhus/p-throttle)                                                                                           | [Queue](../../packages/admission/README.md) transfers values with overflow handling, priority aging and weighted fairness. The consumer runs the job.                                                                                 |
| Transform a collection or adapt existing APIs | [p-map](https://github.com/sindresorhus/p-map), [p-filter](https://github.com/sindresorhus/p-filter), [p-event](https://github.com/sindresorhus/p-event), [pify](https://github.com/sindresorhus/pify) | No direct equivalent in [core](../../packages/core/src/index.ts), [sync](../../packages/sync/src/index.ts) or [admission](../../packages/admission/src/index.ts). Use a policy inside a mapper when individual items need resilience. |

### Two examples that expose the tradeoff

For the [catalog FAQ](https://github.com/sindresorhus/promise-fun#faq) workload of running 100 functions five at a time, compare these calls with the imports omitted.

```js
await pMap(jobs, (job) => job(), { concurrency: 5 })
```

```js
const slots = new Semaphore(5)
await Promise.all(jobs.map((job) => slots.run(() => job())))
```

The [semaphore](../../packages/sync/README.md#semaphores) can be shared across batches. This example submits the whole array immediately and leaves queued calls waiting even if one rejects. For a large or unbounded source, [pMapIterable](https://github.com/sindresorhus/p-map#api) offers ordered output and bounded read-ahead with finite limits.

For a write that times out, the important question is whether the first attempt can still commit. [Operation semantics](../../README.md#can-the-work-run-twice) distinguish overlap-safe reads, completed idempotent writes and writes deduplicated by the service. The caller must supply truthful semantics and send any deduplication key. The [execution API](../../packages/execution/README.md) can track work after the caller stops waiting. This is where the extra declaration earns its place.

### Roadmap implications

- **M1 and early M2** already cover [execution policies](../../packages/policies/README.md), [deterministic time](../../packages/time/README.md), [synchronization](../../packages/sync/README.md) and [queue ordering](../../packages/admission/README.md).
- **Remaining phase 6** specifies [admission policies](../phase-6.md#gates-and-concurrency-limiting) that hold capacity until protected work finishes cleanup. Placing a limiter outside retry holds capacity during backoff. Placing it inside lets other requests use that capacity between attempts. A plain semaphore around a promise that times out can release too early.
- **Later M2 and M3** add rate limits, budgets, health, circuit breakers, named resources and production telemetry. **M4 and M5** explore caching, hedging, distributed coordination, durability and integrations. The [roadmap](../roadmap.md) leaves later APIs open and gives no explicit milestone for general-purpose collection helpers.

My recommendation is to lead the [getting started guide](../../README.md) with two paths, one for a single bounded call and one for safe retries. Show how to use an existing mapper with a resilient operation. Test demand for a separate mapping API against workloads that require shared limits across batches or precise cancellation behavior.
