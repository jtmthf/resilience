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

Revision 148aedf20569752c4143ddbb8721366f687c4405
Node.js v26.15.1, Apple M2, darwin 27.3.0 arm64

Each cell gives the first and second run. The machine was not idle, because a browser was using
one core. Between these runs and two on an earlier revision, the unchanged hand-written rows
varied by up to 13%, so treat smaller differences in time as noise and measure both revisions
again before comparing against this table. Allocation varied by less than 1%.

#### signal-set

Wait on a signal that is already set.

| Library                       |         µs/op |                     Range |         KB/op |
| ----------------------------- | ------------: | ------------------------: | ------------: |
| hand-written                  | 0.085 / 0.086 | 0.082–0.086 / 0.076–0.096 | 0.513 / 0.514 |
| resilience                    | 0.090 / 0.089 | 0.085–0.097 / 0.084–0.095 | 0.602 / 0.602 |
| resilience (signal and scope) | 0.088 / 0.087 | 0.086–0.098 / 0.084–0.092 | 0.602 / 0.602 |

Passing a signal and scope allocates nothing more, because a wait that need not pend only checks
them. The remaining allocation is a fresh promise for each wait.

#### signal-wake

Wait on an unset signal, then set it to wake the waiter.

| Library      |         µs/op |                     Range |         KB/op |
| ------------ | ------------: | ------------------------: | ------------: |
| hand-written | 0.113 / 0.110 | 0.106–0.114 / 0.108–0.123 | 0.818 / 0.818 |
| resilience   | 0.158 / 0.155 | 0.158–0.158 / 0.154–0.157 | 1.207 / 1.207 |

The extra 0.045 µs and 0.39 KB pay for a waiter that can be removed or rejected individually.

#### signal-interruptible

Wait on an unset signal with an interruption source that stays live, then set it.

| Library                       |         µs/op |                     Range |         KB/op |
| ----------------------------- | ------------: | ------------------------: | ------------: |
| resilience (scope)            | 0.271 / 0.278 | 0.271–0.395 / 0.268–0.299 | 1.792 / 1.797 |
| hand-written (signal)         | 0.461 / 0.462 | 0.436–0.511 / 0.417–0.478 | 2.766 / 2.768 |
| resilience (signal)           | 0.546 / 0.515 | 0.534–0.554 / 0.468–0.542 | 2.610 / 2.599 |
| resilience (signal and scope) | 0.572 / 0.585 | 0.523–0.594 / 0.533–0.659 | 2.742 / 2.750 |

A scope is cheaper than a signal because following one uses no host listener.

### Automatic-reset signals

Revision eaae89c7d10d35b368796da41f5de25d9e286e45
Node.js v26.15.1, Apple M2, darwin 27.3.0 arm64

Every operation waits, then sets the signal from a microtask, so a batch queues all its waiters
before the first set. The hand-written signal keeps resolvers in an array. It wakes one waiter per
set and remembers one indication, but it cannot close or drop a waiter that gives up. Each row
gives the median of three runs, beside the fastest and slowest round of any run. Other work was running on the machine.

| Scenario                  | Library            | µs/op |       Range | KB/op |
| ------------------------- | ------------------ | ----: | ----------: | ----: |
| `signal-auto-reset`       | hand-written       | 0.170 | 0.163–0.187 | 1.044 |
| `signal-auto-reset`       | resilience         | 0.234 | 0.226–0.241 | 1.262 |
| `signal-auto-reset`       | resilience (scope) | 0.364 | 0.347–0.392 | 1.861 |
| `signal-auto-reset-queue` | hand-written       | 0.233 | 0.223–0.289 | 1.048 |
| `signal-auto-reset-queue` | resilience         | 0.549 | 0.490–0.584 | 1.358 |
| `signal-auto-reset-queue` | resilience (scope) | 0.990 | 0.889–1.107 | 1.925 |

The queue scenario starts 10,000 waiters together. The extra time and allocation pay for removing
any waiter in constant time when it is interrupted. In a separate probe on revision df4ff2b, each
set took 0.06, 0.09 and 0.21 µs with 10,000, 100,000 and 1,000,000 waiters queued. Taking the first
entry of a `Set` instead is quadratic in V8 and needed 1.9 s to empty a queue of 100,000.

Manual reset now shares this queue. Five paired runs against revision 736338e varied by up to 28%
in the unchanged hand-written rows, more than any consistent difference in the others. Their median
ratios were 0.97–1.05 for the hand-written rows and 1.00–1.12 for Resilience. The highest,
`signal-interruptible` with a signal, has a median of 1.02 relative to the hand-written row of the
same run. Allocation fell by 6% for `signal-set` and rose by 6% for `signal-wake` and 2–3% for
`signal-interruptible`. No regression is confirmed, but repeat this on an idle machine before
relying on a smaller difference.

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

### Conditions

Run `pnpm bench condition-plain condition-mixed`. Measured on
c4b83ffad5840a04db09cdd504963e2ce1e0a2fa, Node.js v26.15.1, Apple M2, darwin 27.3.0 arm64.
Each operation registers a plain wait, notifies one waiter and awaits completion.
The mixed case leaves 32 false predicates ahead of the plain waiter. The hand-written
array uses `findIndex` and `splice` and omits interruption, closure and predicate
failure handling. Portable tests separately count predicate evaluations and clock
reads to check selection cost.

| Scenario        | Library      | µs/op |       Range | KB/op |
| --------------- | ------------ | ----: | ----------: | ----: |
| condition-plain | hand-written | 0.150 | 0.142–0.187 | 1.049 |
| condition-plain | resilience   | 0.137 | 0.136–0.139 | 1.035 |
| condition-mixed | hand-written | 0.188 | 0.187–0.216 | 0.894 |
| condition-mixed | resilience   | 0.290 | 0.289–0.328 | 1.037 |

Scanning 32 predicates added 0.153 µs per operation for `Condition` with little
change in allocation. Treat this as an initial baseline. The hand-written plain
case varied from 0.250 to 0.150 µs between the development and committed runs.

## Contended permits

The `semaphore-contended` scenario starts 1,000 callers together on one slot. All but the first
queue. The hand-written queue hands the slot over through an array of promise resolvers. It cannot
close, and a caller cannot leave it. `Semaphore` reserves the slot for the next caller, checks for
interruption before starting its work and removes interrupted callers in constant time. Every source
stays live, so the scenario measures subscribing and detaching, not cancellation storms, which
belong to [#165](https://github.com/jtmthf/resilience/issues/165).

Revision e410b619aae1fb88f61ef12422bec4741bd051bd

Node.js v26.15.1, Apple M2, darwin 27.3.0 arm64

Each cell gives the first and second run. The machine was in use, with a load average above 7.

| Library             |         µs/op |                     Range |         KB/op |
| ------------------- | ------------: | ------------------------: | ------------: |
| hand-written        | 0.217 / 0.185 | 0.212–0.224 / 0.184–0.193 | 1.035 / 1.035 |
| resilience          | 0.260 / 0.221 | 0.219–0.261 / 0.219–0.228 | 1.785 / 1.785 |
| resilience (scope)  | 0.416 / 0.437 | 0.413–0.557 / 0.411–0.479 | 2.312 / 2.326 |
| resilience (signal) | 0.492 / 0.496 | 0.492–0.505 / 0.492–0.516 | 2.586 / 2.585 |

The extra 0.04 µs and 0.75 KB pay for a queue entry that can leave from any position and for the
separate reservation step.

### Effect on established paths

Four pairs compared this revision with 736338e60a46ef5f2d5adab7841e5cbc322a5484, alternating which
ran first. Times are the median µs/op of the `resilience` row.

| Scenario    | Pair | Before |       Range | After |       Range | Ratio |
| ----------- | ---: | -----: | ----------: | ----: | ----------: | ----: |
| `permit`    |    1 |  0.054 | 0.048–0.056 | 0.049 | 0.047–0.075 |  0.91 |
| `permit`    |    2 |  0.051 | 0.050–0.070 | 0.055 | 0.054–0.062 |  1.08 |
| `permit`    |    3 |  0.058 | 0.057–0.063 | 0.055 | 0.054–0.063 |  0.95 |
| `permit`    |    4 |  0.053 | 0.052–0.056 | 0.053 | 0.052–0.055 |  1.00 |
| `semaphore` |    1 |  0.098 | 0.092–0.126 | 0.108 | 0.093–0.116 |  1.10 |
| `semaphore` |    2 |  0.130 | 0.098–0.139 | 0.105 | 0.100–0.108 |  0.81 |
| `semaphore` |    3 |  0.110 | 0.105–0.115 | 0.111 | 0.103–0.112 |  1.01 |
| `semaphore` |    4 |  0.103 | 0.098–0.106 | 0.106 | 0.104–0.110 |  1.03 |

The median ratio is 0.97 for `permit` and 1.02 for `semaphore`. The first `semaphore` pair and the
second `permit` pair crossed the 5% trigger, and the other pairs did not confirm either.
Allocation stayed at 0.129–0.130 KB/op for `permit` and 0.578–0.580 KB/op for `semaphore`. Another
pair was discarded because outside load slowed every row, including the hand-written ones. Repeat
the comparison on an idle machine before relying on differences this small.

The `signal-*` scenarios share the changed waiter. This is the first pair, with allocation before
and after.

| Scenario               | Library                       | Before |       Range | After |       Range |         KB/op |
| ---------------------- | ----------------------------- | -----: | ----------: | ----: | ----------: | ------------: |
| `signal-set`           | resilience                    |  0.088 | 0.088–0.102 | 0.091 | 0.088–0.091 | 0.602 / 0.602 |
| `signal-set`           | resilience (signal and scope) |  0.091 | 0.086–0.093 | 0.092 | 0.084–0.095 | 0.602 / 0.603 |
| `signal-wake`          | resilience                    |  0.188 | 0.170–0.193 | 0.178 | 0.160–0.210 | 1.211 / 1.209 |
| `signal-interruptible` | resilience (scope)            |  0.293 | 0.288–0.315 | 0.301 | 0.290–0.340 | 1.792 / 1.792 |
| `signal-interruptible` | resilience (signal)           |  0.509 | 0.477–0.523 | 0.486 | 0.485–0.590 | 2.596 / 2.599 |
| `signal-interruptible` | resilience (signal and scope) |  0.583 | 0.561–0.744 | 0.557 | 0.525–0.661 | 2.746 / 2.756 |

## Weighted permits

`semaphore-weighted` holds two of four free units through one callback. `semaphore-weighted-contended`
starts 1,000 callers together on four units, with weights cycling from 1 to 4, so the first waiting
caller often does not fit. `semaphore-resize` queues one caller, grows the capacity to admit it and
shrinks it again while both callers hold a unit. The hand-written queue keeps weights beside promise
resolvers in an array and admits callers in arrival order. It validates nothing, has no maximum,
cannot close, and a caller cannot leave it.

Revision d3febe22e8d9c7dde257d59e2a703681563112d6

Node.js v24.24.0, Apple M2, darwin 27.3.0 arm64

Each cell gives the first and second run. The machine was in use, with a load average near 3.

| Scenario                       | Library            |         µs/op |                     Range |         KB/op |
| ------------------------------ | ------------------ | ------------: | ------------------------: | ------------: |
| `semaphore-weighted`           | hand-written       | 0.095 / 0.093 | 0.094–0.097 / 0.092–0.095 | 0.697 / 0.697 |
| `semaphore-weighted`           | resilience         | 0.097 / 0.094 | 0.092–0.098 / 0.092–0.097 | 0.722 / 0.722 |
| `semaphore-weighted-contended` | hand-written       | 0.211 / 0.209 | 0.209–0.212 / 0.209–0.211 | 1.223 / 1.223 |
| `semaphore-weighted-contended` | resilience         | 0.241 / 0.242 | 0.240–0.243 / 0.239–0.243 | 1.827 / 1.827 |
| `semaphore-weighted-contended` | resilience (scope) | 0.442 / 0.442 | 0.440–0.449 / 0.442–0.446 | 2.342 / 2.343 |
| `semaphore-resize`             | hand-written       | 0.191 / 0.193 | 0.189–0.204 / 0.190–0.194 | 1.387 / 1.387 |
| `semaphore-resize`             | resilience         | 0.232 / 0.232 | 0.231–0.238 / 0.230–0.235 | 1.925 / 1.925 |

### Effect on unit permits

Five pairs compared this revision with 761208c5d08f8b2bb73f80c21bd35100c6969a89, alternating which
ran first in each of three rounds. Each time is the median of the five pairs' medians. The ratio is
the median of the paired ratios. Allocation comes from two `pnpm bench` runs of each revision, which
agreed to within 0.001 KB/op.

| Scenario              | Library            | Before | After | Ratio | Ratio range |         KB/op |
| --------------------- | ------------------ | -----: | ----: | ----: | ----------: | ------------: |
| `permit`              | resilience         |  0.049 | 0.050 |  1.01 |   0.99–1.08 | 0.281 / 0.289 |
| `semaphore`           | resilience         |  0.093 | 0.094 |  1.01 |   0.98–1.05 | 0.714 / 0.722 |
| `semaphore-contended` | resilience         |  0.220 | 0.224 |  1.02 |   1.01–1.03 | 1.777 / 1.793 |
| `semaphore-contended` | resilience (scope) |  0.422 | 0.423 |  1.01 |   1.00–1.01 | 2.316 / 2.370 |
| `permit`              | hand-written       |  0.045 | 0.045 |  1.01 |   0.96–1.04 | 0.249 / 0.249 |
| `semaphore`           | hand-written       |  0.090 | 0.090 |  1.01 |   0.97–1.03 | 0.665 / 0.665 |

One `permit` pair crossed the 5% trigger and the other four did not confirm it. The hand-written rows,
which did not change, moved by the same 1–2%. Recording the weight adds 8 bytes to each permit and
16–54 to each queued caller. These numbers come from an older Node.js version than the tables above,
which allocates more, so compare them only with each other.
