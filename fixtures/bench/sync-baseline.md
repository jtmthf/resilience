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

The `signal-set`, `signal-wake` and `signal-interruptible` scenarios wait on a manual-reset signal
and check that the wait fulfills after one work call. `AsyncSignal` gives each waiter its own
promise, rejects waits on closure and removes an ended waiter at once. The hand-written signal
shares one promise between waiters until reset. It cannot close, and callers that stop waiting
leave their reactions on it. The hand-written interruptible wait adds one abort listener and
removes it afterwards. Unlike `AsyncSignal`, it misses an abort when another listener stops
propagation, accepts no scope and cannot tell whether an overdue deadline came before the set.
Every source stays live, so the scenarios measure subscribing and detaching, not interruption.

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

### Asynchronous signals

Revision 8c3473213133fde9d5bbe7a4601988268771a82c
Node.js v26.15.1, Apple M2, darwin 27.3.0 arm64

Each cell gives the first and second run. A browser used one core throughout, but the medians of
the two runs differ by at most 4%. `deferred` measured 0.063 and 0.065 µs with an unchanged
0.393 KB/op on this revision, within the range recorded above.

#### signal-set

Wait on a signal that is already set.

| Library                       |         µs/op |                     Range |         KB/op |
| ----------------------------- | ------------: | ------------------------: | ------------: |
| hand-written                  | 0.076 / 0.077 | 0.075–0.078 / 0.076–0.079 | 0.513 / 0.515 |
| resilience                    | 0.084 / 0.083 | 0.083–0.090 / 0.082–0.086 | 0.602 / 0.602 |
| resilience (signal and scope) | 0.087 / 0.084 | 0.083–0.091 / 0.083–0.092 | 0.602 / 0.602 |

Passing a signal and scope allocates nothing more, because a wait that need not pend only checks
them. The remaining difference is a fresh promise for each wait.

#### signal-wake

Wait on an unset signal, then set it to wake the waiter.

| Library      |         µs/op |                     Range |         KB/op |
| ------------ | ------------: | ------------------------: | ------------: |
| hand-written | 0.109 / 0.108 | 0.103–0.111 / 0.107–0.109 | 0.818 / 0.818 |
| resilience   | 0.148 / 0.151 | 0.146–0.153 / 0.149–0.152 | 1.148 / 1.148 |

The extra 0.04 µs and 0.33 KB pay for a waiter that can be removed or rejected individually.

#### signal-interruptible

Wait on an unset signal with an interruption source that stays live, then set it.

| Library                       |         µs/op |                     Range |         KB/op |
| ----------------------------- | ------------: | ------------------------: | ------------: |
| resilience (scope)            | 0.258 / 0.257 | 0.256–0.261 / 0.252–0.264 | 1.747 / 1.714 |
| hand-written (signal)         | 0.424 / 0.422 | 0.422–0.432 / 0.420–0.431 | 2.766 / 2.765 |
| resilience (signal)           | 0.450 / 0.464 | 0.448–0.462 / 0.461–0.466 | 2.546 / 2.547 |
| resilience (signal and scope) | 0.517 / 0.517 | 0.516–0.525 / 0.516–0.517 | 2.676 / 2.676 |

A scope is cheaper than a signal because following one uses no host listener.
