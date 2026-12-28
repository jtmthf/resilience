# Phase 5 synchronization baseline

The [scenarios](src/scenarios.ts) describe each comparison. See
[Comparing revisions](README.md#comparing-revisions) before using these numbers.

## Guarantees and checks

The `deferred` scenario creates a promise, keeps its resolver separate, resolves it once and
awaits the value. Every row checks a native promise resolving to `value` after one work call.
`Promise.withResolvers()` is the ES2024 built-in and the lower bound. `Deferred` supplies the same
native promise and resolver, and adds a read-only `resolved` flag and boolean results that report
whether the first `resolve` or `reject` won. Neither row uses cancellation, timers or disposal.
The scenario does not exercise rejection or promise adoption; those paths delegate to the native
resolver and promise, with only the flag check before it.

## Measurements

Time is the median of three round means with their minimum and maximum in µs/op.
KB/op estimates allocated bytes divided by 1,000 in a separate run with a larger young generation.
Each case runs in an isolated process and the order changes each round.

Revision 401a1aae8d05168df9ee41da1afe1c6bb142f404
Node.js v26.15.1, Apple M2, darwin 27.3.0 arm64

### deferred

Create a promise with its resolver kept separate, resolve it once and await the value.

Checked a native promise resolving to `value` after 1 work call. Concurrency 1.

| Library                 | µs/op |       Range | KB/op |
| ----------------------- | ----: | ----------: | ----: |
| Promise.withResolvers() | 0.059 | 0.058–0.060 | 0.337 |
| resilience              | 0.063 | 0.063–0.064 | 0.393 |

A second run on the same revision gave 0.059 (0.058–0.059) and 0.337 KB/op for
`Promise.withResolvers()`, and 0.064 (0.059–0.068) and 0.393 KB/op for `Deferred`. `Deferred`
costs 0.004–0.005 µs and 0.056 KB (56 bytes) per operation more than the built-in for the added
`resolved` state and boolean results. The promise itself dominates the measured path; the
allocation difference is the controller's flag and class instance.

## Uncontended permits

Run `pnpm bench permit semaphore` with the same measurement settings described above.
Both handwritten cases guard one slot with a boolean. The first clears it immediately
and returns a resolved promise for the harness. The second uses `try/finally` around
the same asynchronous callback as `Semaphore.run`. The semaphore additionally checks
closure and issues a disposable permit with idempotent release. Each case reuses its
slot across operations. Neither path needs a queue or subscriptions.

Revision 27e846e69d7d3cd753c633061e9fe2af50539ca0

Node.js v26.15.1, Apple M2, darwin 27.3.0 arm64

### permit

Claim one free slot, release it immediately and return the value.

Checked a native promise resolving to `value` after 1 work call. Concurrency 1.

| Library      | µs/op |       Range | KB/op |
| ------------ | ----: | ----------: | ----: |
| hand-written | 0.042 | 0.042–0.046 | 0.097 |
| resilience   | 0.047 | 0.046–0.048 | 0.129 |

### semaphore

Hold a free slot through one asynchronous callback.

Checked a native promise resolving to `value` after 1 work call. Concurrency 1.

| Library      | µs/op |       Range | KB/op |
| ------------ | ----: | ----------: | ----: |
| hand-written | 0.086 | 0.084–0.090 | 0.529 |
| resilience   | 0.096 | 0.088–0.099 | 0.578 |

A repeat gave 0.042 vs 0.049 µs/op for explicit release and 0.086 vs 0.095 µs/op
for the callback. Across both runs the extra allocation was about 32 bytes and
48–49 bytes respectively. The handwritten paths have no transferable owner object.
These are initial baselines for future revision comparisons.
