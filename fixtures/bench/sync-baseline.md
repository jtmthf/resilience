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
stays live, so the scenario measures subscribing and detaching. [Cancellation storms](#established-libraries-and-cancellation-storms)
are measured separately.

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
caller often does not fit. `semaphore-resize` queues one caller, grows the capacity to reserve a unit
for it, then shrinks it again while the first owner still holds the other. The hand-written queue
keeps weights beside promise resolvers in an array and admits callers in arrival order. It validates
nothing, has no maximum, cannot close, and a caller cannot leave it.

Revision c1dad4b96f0cfbe5672ab69abff00e3718d8e434

Node.js v26.15.1, Apple M2, darwin 27.3.0 arm64

Each cell gives the first and second run. The machine was in use, with a load average near 3.

| Scenario                       | Library            |         µs/op |                     Range |         KB/op |
| ------------------------------ | ------------------ | ------------: | ------------------------: | ------------: |
| `semaphore-weighted`           | hand-written       | 0.088 / 0.088 | 0.087–0.090 / 0.088–0.088 | 0.562 / 0.562 |
| `semaphore-weighted`           | resilience         | 0.091 / 0.095 | 0.090–0.091 / 0.093–0.096 | 0.588 / 0.587 |
| `semaphore-weighted-contended` | hand-written       | 0.198 / 0.198 | 0.196–0.198 / 0.197–0.201 | 1.075 / 1.074 |
| `semaphore-weighted-contended` | resilience         | 0.238 / 0.237 | 0.238–0.239 / 0.237–0.238 | 1.867 / 1.867 |
| `semaphore-weighted-contended` | resilience (scope) | 0.433 / 0.428 | 0.427–0.436 / 0.428–0.458 | 2.385 / 2.384 |
| `semaphore-resize`             | hand-written       | 0.177 / 0.175 | 0.175–0.179 / 0.175–0.178 | 1.090 / 1.091 |
| `semaphore-resize`             | resilience         | 0.232 / 0.234 | 0.232–0.233 / 0.231–0.236 | 1.853 / 1.855 |

### Effect on unit permits

Five pairs compared this revision with 761208c5d08f8b2bb73f80c21bd35100c6969a89, alternating which
ran first in each of three rounds. Each time is the median of the five pairs' medians in µs/op. The
ratio is the median of the paired ratios. KB/op, before and after, comes from the first `pnpm bench`
run of each revision.

| Scenario              | Library            | Before | After | Ratio | Ratio range |         KB/op |
| --------------------- | ------------------ | -----: | ----: | ----: | ----------: | ------------: |
| `permit`              | resilience         |  0.048 | 0.046 |  0.99 |   0.90–1.02 | 0.129 / 0.137 |
| `semaphore`           | resilience         |  0.092 | 0.090 |  0.98 |   0.96–1.00 | 0.579 / 0.586 |
| `semaphore-contended` | resilience         |  0.221 | 0.228 |  1.03 |   1.02–1.03 | 1.785 / 1.835 |
| `semaphore-contended` | resilience (scope) |  0.410 | 0.412 |  1.01 |   1.00–1.02 | 2.325 / 2.412 |
| `permit`              | hand-written       |  0.042 | 0.041 |  0.99 |   0.96–1.01 | 0.097 / 0.097 |
| `semaphore`           | hand-written       |  0.088 | 0.085 |  0.97 |   0.94–1.00 | 0.529 / 0.530 |

No pair crossed a trigger. Uncontended time did not change beyond the drift of the hand-written rows.
Recording the weight adds 8 bytes, or 6%, to each permit. A queued caller costs about 3% more time
and 50–90 bytes.

## Established libraries and cancellation storms

Run `pnpm bench permit semaphore semaphore-contended semaphore-cancellation semaphore-weighted semaphore-weighted-contended`.
These rows add `async-mutex` 0.5.0 and `async-sema` 3.1.1 to the scenarios above, with the same
work, capacity and weights. Both serve callers in arrival order here and neither lets one waiting
caller leave the queue. `async-mutex` supports weights and priorities, has an idempotent releaser
and can reject every waiting caller at once. `async-sema` has no weights and its release does not
check for an owner, so releasing twice adds capacity.

`semaphore-cancellation` queues 10,000 callers on a slot that is never free, each with its own
interruption source, then interrupts them newest first. The times include creating the source. The
hand-written queue keeps resolvers in a `Set` and adds one abort listener per caller, which misses
an abort when another listener stops propagation.

Revision e030814fb8791f32e4e22f4b5ee62d4c072d3d34

Node.js v26.15.1, Apple M2, darwin 27.3.0 arm64

Each cell gives the first and second run. The load average was about 3.

| Scenario                       | Library               |         µs/op |                     Range |         KB/op |
| ------------------------------ | --------------------- | ------------: | ------------------------: | ------------: |
| `permit`                       | hand-written          | 0.041 / 0.041 | 0.041–0.044 / 0.040–0.043 | 0.097 / 0.097 |
| `permit`                       | resilience            | 0.046 / 0.045 | 0.046–0.046 / 0.044–0.048 | 0.137 / 0.137 |
| `permit`                       | async-sema            | 0.056 / 0.052 | 0.052–0.059 / 0.052–0.055 | 0.097 / 0.097 |
| `semaphore`                    | hand-written          | 0.084 / 0.083 | 0.083–0.084 / 0.083–0.085 | 0.529 / 0.529 |
| `semaphore`                    | resilience            | 0.090 / 0.091 | 0.089–0.093 / 0.090–0.092 | 0.586 / 0.586 |
| `semaphore`                    | async-sema            | 0.129 / 0.129 | 0.128–0.133 / 0.129–0.131 | 0.677 / 0.677 |
| `semaphore`                    | async-mutex           | 0.701 / 0.694 | 0.697–0.701 / 0.688–0.700 | 2.755 / 2.752 |
| `semaphore-contended`          | hand-written          | 0.184 / 0.184 | 0.183–0.189 / 0.183–0.185 | 1.035 / 1.035 |
| `semaphore-contended`          | async-sema            | 0.193 / 0.193 | 0.192–0.194 / 0.192–0.194 | 1.189 / 1.189 |
| `semaphore-contended`          | resilience            | 0.226 / 0.225 | 0.224–0.228 / 0.225–0.227 | 1.835 / 1.835 |
| `semaphore-contended`          | resilience (scope)    | 0.413 / 0.411 | 0.410–0.414 / 0.410–0.416 | 2.412 / 2.412 |
| `semaphore-contended`          | resilience (signal)   | 0.502 / 0.504 | 0.491–0.503 / 0.504–0.508 | 2.647 / 2.647 |
| `semaphore-contended`          | async-mutex           | 0.803 / 0.803 | 0.799–0.813 / 0.786–0.803 | 2.932 / 2.934 |
| `semaphore-cancellation`       | hand-written (signal) | 0.783 / 0.761 | 0.761–0.802 / 0.761–0.766 | 2.038 / 2.038 |
| `semaphore-cancellation`       | resilience (scope)    | 1.209 / 1.216 | 1.187–1.231 / 1.210–1.224 | 3.508 / 3.509 |
| `semaphore-cancellation`       | resilience (signal)   | 3.911 / 3.888 | 3.877–3.948 / 3.877–3.889 | 5.736 / 5.737 |
| `semaphore-weighted`           | resilience            | 0.092 / 0.091 | 0.091–0.094 / 0.091–0.092 | 0.587 / 0.587 |
| `semaphore-weighted`           | hand-written          | 0.093 / 0.092 | 0.090–0.093 / 0.091–0.094 | 0.562 / 0.562 |
| `semaphore-weighted`           | async-mutex           | 0.700 / 0.699 | 0.693–0.707 / 0.694–0.707 | 2.756 / 2.760 |
| `semaphore-weighted-contended` | hand-written          | 0.197 / 0.197 | 0.196–0.198 / 0.197–0.201 | 1.075 / 1.075 |
| `semaphore-weighted-contended` | resilience            | 0.240 / 0.238 | 0.239–0.240 / 0.238–0.240 | 1.867 / 1.867 |
| `semaphore-weighted-contended` | resilience (scope)    | 0.432 / 0.432 | 0.426–0.434 / 0.430–0.433 | 2.385 / 2.385 |
| `semaphore-weighted-contended` | async-mutex           | 0.824 / 0.819 | 0.818–0.825 / 0.816–0.832 | 2.929 / 2.940 |

Interrupting through a signal costs about 3.9 µs per caller, against 1.2 µs for a scope and 0.8 µs
for the hand-written queue. A separate probe took the fastest of eight rounds. Queueing and interrupting through a signal took
1.9, 2.3 and 3.4 µs per caller with 1,000, 10,000 and 100,000 callers, so the growth is far from
quadratic. Through a scope it took 0.6, 0.3 and 0.9 µs.
A profile attributed most of the time to garbage collection and to the `AbortSignal.any()` that
follows each signal, which belongs to the cancellation package and not to the semaphore's queue.

### Regression thresholds

Three pairs compared this revision with e410b619aae1fb88f61ef12422bec4741bd051bd, the first with
contended permits, alternating which ran first, at a load average of 3.1 to 3.5. This covers every semaphore change since then
together, so that small slowdowns cannot accumulate unseen. Each time is the median of the three
runs' medians in µs/op, and each ratio is the median of the paired ratios. For a contended row, 0.90 of the
throughput is a time ratio of 1.11.

| Scenario              | Library             | Before | After | Time ratio | Ratio range |         KB/op | KB ratio |
| --------------------- | ------------------- | -----: | ----: | ---------: | ----------: | ------------: | -------: |
| `permit`              | hand-written        |  0.041 | 0.042 |       1.02 |   1.00–1.02 | 0.097 / 0.097 |     1.00 |
| `permit`              | resilience          |  0.046 | 0.047 |       1.00 |   1.00–1.02 | 0.129 / 0.137 |     1.06 |
| `semaphore`           | hand-written        |  0.084 | 0.085 |       1.02 |   0.98–1.04 | 0.530 / 0.529 |     1.00 |
| `semaphore`           | resilience          |  0.091 | 0.090 |       1.00 |   0.99–1.00 | 0.579 / 0.586 |     1.01 |
| `semaphore-contended` | hand-written        |  0.184 | 0.183 |       0.99 |   0.98–1.01 | 1.035 / 1.035 |     1.00 |
| `semaphore-contended` | resilience          |  0.220 | 0.226 |       1.03 |   1.03–1.03 | 1.786 / 1.835 |     1.03 |
| `semaphore-contended` | resilience (scope)  |  0.410 | 0.412 |       1.00 |   1.00–1.01 | 2.326 / 2.397 |     1.03 |
| `semaphore-contended` | resilience (signal) |  0.486 | 0.495 |       1.02 |   1.01–1.03 | 2.585 / 2.648 |     1.02 |

No row reached a trigger. The largest changes are 3% more time for a contended caller and 8 bytes,
or 6%, for a bare permit, which records its weight. Weighted and resizing scenarios have no earlier
revision to compare with, and the semaphore's source has not changed since their baseline above.
The execution packages' source has not changed since the base revision either, so the five execution
scenarios were not measured again.

## Mutexes

Run `pnpm bench mutex mutex-acquire mutex-contended`. Every row holds one lock at a time and serves
callers in arrival order. `mutex` and `mutex-contended` hold it through an asynchronous callback and
release it even if the callback fails. `mutex-acquire` waits for a free lock and releases it by hand,
or with `using`. Its hand-written row sets a flag, awaits a settled promise and clears the flag. It
cannot queue. `Mutex` also closes, interrupts individual callers and issues a permit that can be
released only once. The hand-written queue is the one from [Contended permits](#contended-permits).
The guarantees of `async-mutex` and `async-sema` are listed under
[Established libraries](#established-libraries-and-cancellation-storms). `resilience (Semaphore)`
does the same work with `new Semaphore(1)`, which shows what the mutex adds.

Revision f073829291f5fb03ed2e36ce4ded9c8ecd174d01

Node.js v26.15.1, Apple M2, darwin 27.3.0 arm64

The `mutex-acquire` rows come from revision 5a5d1ef5aacb4f399f4ac51c85864fb44e7edabf, which added the
hand-written row and changed nothing else. Each cell gives the first and second run. The machine was
in use, with a load average between 2.5 and 4.5.

| Scenario          | Library                |         µs/op |                     Range |         KB/op |
| ----------------- | ---------------------- | ------------: | ------------------------: | ------------: |
| `mutex`           | hand-written           | 0.094 / 0.090 | 0.092–0.095 / 0.089–0.097 | 0.562 / 0.562 |
| `mutex`           | resilience (Semaphore) | 0.092 / 0.091 | 0.090–0.098 / 0.091–0.100 | 0.586 / 0.587 |
| `mutex`           | resilience             | 0.094 / 0.092 | 0.092–0.094 / 0.090–0.093 | 0.586 / 0.586 |
| `mutex`           | async-sema             | 0.130 / 0.128 | 0.128–0.136 / 0.127–0.131 | 0.677 / 0.677 |
| `mutex`           | async-mutex            | 0.702 / 0.706 | 0.697–0.705 / 0.702–0.709 | 2.867 / 2.868 |
| `mutex-acquire`   | hand-written           | 0.075 / 0.075 | 0.075–0.076 / 0.075–0.080 | 0.449 / 0.449 |
| `mutex-acquire`   | async-sema             | 0.096 / 0.097 | 0.092–0.097 / 0.093–0.100 | 0.540 / 0.540 |
| `mutex-acquire`   | resilience             | 0.096 / 0.095 | 0.094–0.102 / 0.094–0.098 | 0.546 / 0.546 |
| `mutex-acquire`   | resilience (using)     | 0.206 / 0.206 | 0.202–0.207 / 0.205–0.207 | 0.827 / 0.827 |
| `mutex-acquire`   | async-mutex            | 0.690 / 0.686 | 0.684–0.692 / 0.682–0.691 | 2.876 / 2.870 |
| `mutex-contended` | hand-written           | 0.184 / 0.185 | 0.184–0.184 / 0.183–0.186 | 1.035 / 1.035 |
| `mutex-contended` | async-sema             | 0.193 / 0.194 | 0.192–0.193 / 0.193–0.195 | 1.189 / 1.190 |
| `mutex-contended` | resilience (Semaphore) | 0.227 / 0.226 | 0.226–0.227 / 0.225–0.228 | 1.835 / 1.835 |
| `mutex-contended` | resilience             | 0.224 / 0.233 | 0.223–0.229 / 0.227–0.237 | 1.835 / 1.835 |
| `mutex-contended` | resilience (scope)     | 0.412 / 0.407 | 0.410–0.414 / 0.406–0.409 | 2.359 / 2.359 |
| `mutex-contended` | resilience (signal)    | 0.495 / 0.492 | 0.492–0.501 / 0.491–0.493 | 2.631 / 2.631 |
| `mutex-contended` | async-mutex            | 0.819 / 0.811 | 0.819–0.874 / 0.808–0.827 | 3.045 / 3.046 |

The mutex allocates the same as the semaphore behind it and costs the same time within the noise.
Waiting for a free lock and releasing it by hand costs about 0.02 µs and 0.1 KB more than the flag.

`using` adds about 0.1 µs to an uncontended acquisition. A separate probe measured the same increase
for a plain object whose `Symbol.dispose` method only counts, so the cost belongs to the runtime.

The semaphore's own paths change only in the message of the error it closes with, so its scenarios
were not measured again.

## Read-write locks

Run `pnpm bench lock-read lock-write lock-contended`. Every row serves callers in arrival order and
holds the lock through an asynchronous callback, releasing it even if the callback fails.
`lock-contended` starts 1,000 callers together, of whom every tenth writes, so readers queue in batches
of nine. No other library here has a read-write lock. The other rows build one from a weighted queue, in
which a read takes one unit and a write takes all 1,000, just enough for every caller to read at once.
The hand-written queue is the one from [Weighted permits](#weighted-permits). `resilience (Semaphore)`
does the same with `new Semaphore(1_000)`, which shows what the lock adds. `ReadWriteLock`
and `Semaphore` also close, interrupt individual callers and issue permits that can be released only once.
The guarantees of `async-mutex` are listed under
[Established libraries](#established-libraries-and-cancellation-storms).

Revision 1780be43f92ea8a7a50d2109cf03d5d12e50f1de

Node.js v26.15.1, Apple M2, darwin 27.3.0 arm64

Each cell gives the first and second run. The load average was about 3.

| Scenario         | Library                |         µs/op |                     Range |         KB/op |
| ---------------- | ---------------------- | ------------: | ------------------------: | ------------: |
| `lock-read`      | hand-written           | 0.089 / 0.089 | 0.088–0.091 / 0.088–0.093 | 0.562 / 0.562 |
| `lock-read`      | resilience (Semaphore) | 0.092 / 0.092 | 0.091–0.097 / 0.092–0.092 | 0.603 / 0.603 |
| `lock-read`      | resilience             | 0.093 / 0.092 | 0.092–0.095 / 0.092–0.095 | 0.603 / 0.603 |
| `lock-read`      | async-mutex            | 3.694 / 3.696 | 3.660–3.697 / 3.694–3.706 | 2.795 / 2.797 |
| `lock-write`     | hand-written           | 0.091 / 0.089 | 0.088–0.093 / 0.088–0.094 | 0.561 / 0.561 |
| `lock-write`     | resilience (Semaphore) | 0.092 / 0.094 | 0.092–0.093 / 0.089–0.097 | 0.603 / 0.603 |
| `lock-write`     | resilience             | 0.097 / 0.094 | 0.097–0.097 / 0.093–0.097 | 0.604 / 0.603 |
| `lock-write`     | async-mutex            | 3.691 / 3.729 | 3.690–3.694 / 3.696–3.776 | 2.796 / 2.797 |
| `lock-contended` | hand-written           | 0.194 / 0.196 | 0.194–0.197 / 0.195–0.197 | 1.073 / 1.073 |
| `lock-contended` | resilience (Semaphore) | 0.245 / 0.245 | 0.243–0.245 / 0.245–0.246 | 1.891 / 1.891 |
| `lock-contended` | resilience             | 0.251 / 0.248 | 0.247–0.256 / 0.248–0.249 | 1.866 / 1.866 |
| `lock-contended` | resilience (scope)     | 0.446 / 0.447 | 0.443–0.451 / 0.445–0.448 | 2.450 / 2.450 |
| `lock-contended` | resilience (signal)    | 0.521 / 0.524 | 0.521–0.536 / 0.522–0.526 | 2.722 / 2.722 |
| `lock-contended` | async-mutex            | 6.522 / 6.526 | 6.514–6.524 / 6.506–6.538 | 3.027 / 3.027 |

The lock costs about the same as the semaphore behind it. Its allocation is within 2%, and its largest time
difference, 5% in the first `lock-write` run, was gone in the second. Reading and writing cost the same, because the number of units does not affect the work. `async-mutex` loops over
its free units whenever it hands some out, so its time grows with the number of readers it allows.

The semaphore's source has not changed, so its scenarios were not measured again.

## Exclusive resource borrowing (#175)

Run `pnpm bench pool-use`. Measured on bd7e3da with the #175 changes,
Node.js v26.15.1 on Apple M2, darwin 27.3.0 arm64. Each operation borrowed
one warm resource, called its asynchronous method once and returned it.
The hand-written stack assumes one caller and throws on exhaustion. Both
pool paths enforce bounded ownership, wait on contention and guard released
leases. This initial baseline covers uncontended reuse. Issue #180 covers
the broader comparison with other pool implementations.

| Path         | Median µs/op |       Range | Estimated KB/op |
| ------------ | -----------: | ----------: | --------------: |
| Hand-written |        0.087 | 0.086–0.094 |           0.537 |
| Manual lease |        0.175 | 0.173–0.179 |           0.830 |
| Callback     |        0.175 | 0.171–0.182 |           0.894 |

## Countdown latches

Run `pnpm bench latch latch-shared`. A latch opens once, so `latch` creates one for each operation, waits for
it and makes the two reports that open it. `latch-shared` opens one latch that 1,000 callers are waiting for,
and divides the time between them. The hand-written latch is a count and one promise that every waiter shares.
It cannot close, refuse late reports or let one caller stop waiting. `CountdownLatch` does all of these, gives
each waiter its own promise and removes an ended waiter at once. The signal and scope stay live, so their rows
measure subscribing and detaching, not interruption.

Revision 53efee5cbdb313223337856423f03a764a0961a4

Node.js v26.15.1, Apple M2, darwin 27.3.0 arm64

Each cell gives the first and second run. The load average was about 4. Another benchmark started during the
second run, which was up to 10% slower throughout, including the hand-written rows.

| Scenario       | Library             |         µs/op |                     Range |         KB/op |
| -------------- | ------------------- | ------------: | ------------------------: | ------------: |
| `latch`        | hand-written        | 0.104 / 0.108 | 0.100–0.105 / 0.107–0.115 | 0.801 / 0.802 |
| `latch`        | resilience          | 0.169 / 0.177 | 0.169–0.173 / 0.174–0.178 | 1.528 / 1.532 |
| `latch`        | resilience (scope)  | 0.295 / 0.317 | 0.293–0.297 / 0.311–0.318 | 2.129 / 2.131 |
| `latch`        | resilience (signal) | 0.500 / 0.539 | 0.497–0.518 / 0.528–0.549 | 2.936 / 2.942 |
| `latch-shared` | hand-written        | 0.102 / 0.109 | 0.101–0.102 / 0.107–0.109 | 0.570 / 0.570 |
| `latch-shared` | resilience          | 0.186 / 0.195 | 0.185–0.189 / 0.194–0.195 | 1.142 / 1.143 |
| `latch-shared` | resilience (scope)  | 0.376 / 0.414 | 0.372–0.380 / 0.382–0.428 | 1.655 / 1.656 |
| `latch-shared` | resilience (signal) | 0.458 / 0.501 | 0.456–0.465 / 0.498–0.506 | 1.931 / 1.933 |

A latch costs about 0.07 µs and 0.7 KB more than the hand-written one, and each extra waiter about 0.08 µs and
0.6 KB more, mostly for its own promise and its place in the signal's queue. Following a scope or signal adds
the same kind of cost as it does for a signal's own waits.

The signal's source has not changed. The semaphore's changed only in where the check of its constructor's
arguments is defined, so neither was measured again.

## Barriers

Run `pnpm bench barrier barrier-shared`. `barrier` completes one round of two participants for each operation, at
a barrier that lives on. `barrier-shared` completes one round of 1,000 participants and divides the time between
them. The hand-written barrier is a count and one promise that a round shares. It cannot break, reset, close or
let one participant stop waiting. `Barrier` does all of these, gives each participant its own promise and rejects
the peers of an interrupted one. The signal and scope stay live, so their rows measure subscribing and detaching,
not interruption. The last participant to arrive never subscribes.

Revision bf02885d23e647dcb5e1efc67fadb1bac5e75eeb

Node.js v26.15.1, Apple M2, darwin 27.3.0 arm64

Each cell gives the first and second run. The load average was between 4.7 and 6, higher than for the sections
above, so compare these rows only with each other.

| Scenario         | Library             |         µs/op |                     Range |         KB/op |
| ---------------- | ------------------- | ------------: | ------------------------: | ------------: |
| `barrier`        | hand-written        | 0.239 / 0.234 | 0.216–0.241 / 0.223–0.262 | 1.099 / 1.099 |
| `barrier`        | resilience          | 0.352 / 0.349 | 0.340–0.375 / 0.347–0.355 | 2.002 / 1.996 |
| `barrier`        | resilience (scope)  | 0.581 / 0.565 | 0.557–0.589 / 0.565–0.578 | 2.610 / 2.608 |
| `barrier`        | resilience (signal) | 1.127 / 1.142 | 1.126–1.213 / 1.127–1.169 | 3.571 / 3.554 |
| `barrier-shared` | hand-written        | 0.163 / 0.166 | 0.156–0.201 / 0.164–0.167 | 0.554 / 0.554 |
| `barrier-shared` | resilience          | 0.267 / 0.268 | 0.262–0.288 / 0.265–0.281 | 1.069 / 1.069 |
| `barrier-shared` | resilience (scope)  | 0.603 / 0.613 | 0.584–0.654 / 0.590–0.623 | 1.585 / 1.585 |
| `barrier-shared` | resilience (signal) | 0.804 / 0.775 | 0.770–0.851 / 0.762–0.810 | 1.844 / 1.843 |

A round of two costs about 0.11 µs and 0.9 KB more than the hand-written one. In a large round, each participant
costs about 0.1 µs and 0.5 KB more, mostly for its own promise.

### Waiter regression

A waiter now passes the reason of an interruption to its primitive, and a semaphore ignores one that comes before
its request exists. The waits built on them were compared with e8620ba0093d3b120af22e0bc3cf3027ca9b7d10 in nine pairs, alternating which ran
first, at a load average between 4.6 and 7. Each time is the median of the nine runs in µs/op, and each ratio is
the median of the paired ratios.

| Scenario                 | Library             | Before | After | Time ratio | Ratio range |         KB/op | KB ratio |
| ------------------------ | ------------------- | -----: | ----: | ---------: | ----------: | ------------: | -------: |
| `signal-interruptible`   | resilience (signal) |  0.671 | 0.670 |       0.97 |   0.95–1.06 | 2.917 / 2.919 |     1.00 |
| `signal-interruptible`   | resilience (scope)  |  0.386 | 0.369 |       0.95 |   0.74–1.03 | 2.021 / 2.020 |     1.00 |
| `signal-wake`            | resilience          |  0.180 | 0.180 |       1.00 |   0.85–1.04 | 1.423 / 1.424 |     1.00 |
| `semaphore-contended`    | resilience          |  0.258 | 0.255 |       0.99 |   0.91–1.02 | 1.865 / 1.866 |     1.00 |
| `semaphore-cancellation` | resilience (scope)  |  1.567 | 1.601 |       1.02 |   0.94–1.06 | 3.551 / 3.548 |     1.00 |
| `semaphore-cancellation` | resilience (signal) |  6.308 | 6.338 |       0.99 |   0.95–1.03 | 5.994 / 5.993 |     1.00 |
| `semaphore`              | resilience          |  0.126 | 0.128 |       1.03 |   0.91–1.10 | 0.722 / 0.722 |     1.00 |
| `latch`                  | resilience          |  0.277 | 0.272 |       0.98 |   0.75–1.08 | 1.678 / 1.676 |     1.00 |
| `latch-shared`           | resilience (scope)  |  0.656 | 0.666 |       1.00 |   0.93–1.07 | 1.656 / 1.655 |     1.00 |

No row reached a trigger. The execution packages' source has not changed, so their scenarios were not measured
again.

## Keyed mutexes

Run `pnpm bench keyed-reuse keyed-independent keyed-contended`. Every row holds one lock per key, serves
callers of a key in arrival order and holds the key through an asynchronous callback, releasing it even
if the callback fails. `keyed-reuse` cycles through 10 free keys one call at a time. `keyed-independent`
holds 1,000 different keys at once. `keyed-contended` queues 1,000 callers on 10 keys.

The hand-written map stores a queue of resolvers for each key in use and deletes it once the key is free,
as `KeyedMutex` does. It cannot close, interrupt a caller, try without waiting or issue a permit. The rows
marked `kept` look up a `Mutex` or an `async-mutex` lock in a map that never forgets a key. They avoid
creating a lock for each use, but their memory grows with every key ever used.

Revision 2b55af9e02f7dd7d06af59bafda0dfbd9534c059

Node.js v26.15.1, Apple M2, darwin 27.3.0 arm64

Each cell gives the first and second run. The load average was between 2 and 2.6.

| Scenario            | Library                   |         µs/op |                     Range |         KB/op |
| ------------------- | ------------------------- | ------------: | ------------------------: | ------------: |
| `keyed-reuse`       | resilience (kept Mutexes) | 0.107 / 0.107 | 0.105–0.110 / 0.103–0.117 | 0.586 / 0.586 |
| `keyed-reuse`       | hand-written              | 0.149 / 0.150 | 0.146–0.153 / 0.149–0.151 | 0.770 / 0.771 |
| `keyed-reuse`       | resilience                | 0.173 / 0.169 | 0.170–0.175 / 0.168–0.171 | 1.045 / 1.045 |
| `keyed-reuse`       | resilience (signal)       | 0.174 / 0.171 | 0.171–0.176 / 0.170–0.173 | 1.076 / 1.077 |
| `keyed-reuse`       | resilience (scope)        | 0.177 / 0.178 | 0.174–0.179 / 0.174–0.179 | 1.077 / 1.076 |
| `keyed-reuse`       | async-mutex (kept)        | 0.712 / 0.712 | 0.711–0.713 / 0.711–0.712 | 2.867 / 2.866 |
| `keyed-independent` | resilience (kept Mutexes) | 0.140 / 0.143 | 0.140–0.141 / 0.139–0.146 | 0.699 / 0.699 |
| `keyed-independent` | hand-written              | 0.196 / 0.197 | 0.194–0.196 / 0.195–0.199 | 0.816 / 0.816 |
| `keyed-independent` | resilience                | 0.281 / 0.280 | 0.278–0.283 / 0.278–0.282 | 1.091 / 1.091 |
| `keyed-independent` | resilience (signal)       | 0.284 / 0.282 | 0.279–0.299 / 0.279–0.284 | 1.122 / 1.123 |
| `keyed-independent` | resilience (scope)        | 0.285 / 0.285 | 0.284–0.302 / 0.285–0.286 | 1.122 / 1.122 |
| `keyed-independent` | async-mutex (kept)        | 0.819 / 0.815 | 0.806–0.826 / 0.810–0.817 | 2.989 / 2.990 |
| `keyed-contended`   | hand-written              | 0.203 / 0.206 | 0.201–0.213 / 0.205–0.211 | 1.055 / 1.055 |
| `keyed-contended`   | resilience                | 0.248 / 0.248 | 0.247–0.255 / 0.247–0.249 | 1.916 / 1.916 |
| `keyed-contended`   | resilience (kept Mutexes) | 0.262 / 0.268 | 0.259–0.265 / 0.258–0.269 | 1.824 / 1.824 |
| `keyed-contended`   | resilience (scope)        | 0.458 / 0.454 | 0.446–0.474 / 0.441–0.455 | 2.415 / 2.415 |
| `keyed-contended`   | resilience (signal)       | 0.540 / 0.534 | 0.534–0.542 / 0.532–0.542 | 2.723 / 2.723 |
| `keyed-contended`   | async-mutex (kept)        | 0.820 / 0.820 | 0.814–0.825 / 0.819–0.900 | 3.040 / 3.040 |

Forgetting free keys costs 0.06 µs and 0.46 KB for each use of a free key, against keeping its `Mutex`,
because every use creates a semaphore. The hand-written map pays 0.04 µs and 0.18 KB for the same. With
1,000 keys held at once the difference is 0.14 µs. Under contention a key lasts for many callers, and the
keyed mutex takes no longer than the kept ones.

### Semaphore regression

A semaphore now checks whether it is idle after each release, interruption and closure, so its hot paths
and those of the locks built on it were compared with
bd7e3da847c58f27c1c3051426bee272f26a58eb in nine pairs, alternating which ran first, at a load average
of 2 to 3. Each time is the median of the nine runs in µs/op, and each ratio is the median of the paired
ratios.

| Scenario                       | Library               | Before | After | Time ratio | Ratio range |         KB/op | KB ratio |
| ------------------------------ | --------------------- | -----: | ----: | ---------: | ----------: | ------------: | -------: |
| `permit`                       | hand-written          |  0.043 | 0.041 |       0.96 |   0.94–1.10 | 0.096 / 0.096 |     1.00 |
| `permit`                       | resilience            |  0.048 | 0.046 |       1.00 |   0.93–1.04 | 0.137 / 0.137 |     1.00 |
| `semaphore`                    | resilience            |  0.095 | 0.091 |       0.96 |   0.94–1.08 | 0.586 / 0.586 |     1.00 |
| `semaphore-contended`          | hand-written          |  0.183 | 0.182 |       1.00 |   0.98–1.04 | 1.035 / 1.035 |     1.00 |
| `semaphore-contended`          | resilience            |  0.224 | 0.227 |       1.01 |   0.99–1.02 | 1.835 / 1.835 |     1.00 |
| `semaphore-weighted-contended` | resilience            |  0.245 | 0.245 |       1.00 |   0.98–1.02 | 1.900 / 1.900 |     1.00 |
| `mutex`                        | resilience            |  0.094 | 0.091 |       0.99 |   0.93–1.01 | 0.586 / 0.586 |     1.00 |
| `semaphore-cancellation`       | hand-written (signal) |  0.741 | 0.741 |       1.00 |   0.97–1.04 | 2.038 / 2.038 |     1.00 |
| `semaphore-cancellation`       | resilience (scope)    |  1.191 | 1.193 |       1.00 |   0.98–1.02 | 3.508 / 3.507 |     1.00 |
| `semaphore-cancellation`       | resilience (signal)   |  3.829 | 3.836 |       1.00 |   0.98–1.02 | 5.737 / 5.736 |     1.00 |
| `semaphore-resize`             | resilience            |  0.230 | 0.230 |       1.00 |   0.98–1.04 | 1.806 / 1.806 |     1.00 |
| `lock-read`                    | resilience            |  0.096 | 0.094 |       0.96 |   0.91–1.04 | 0.603 / 0.603 |     1.00 |
| `lock-write`                   | resilience            |  0.096 | 0.094 |       0.98 |   0.93–1.07 | 0.603 / 0.603 |     1.00 |
| `lock-contended`               | resilience            |  0.250 | 0.249 |       1.00 |   0.98–1.02 | 1.866 / 1.866 |     1.00 |

No row reached a trigger. The execution packages' source has not changed, so their scenarios were not
measured again. Closing a semaphore has no scenario.

## Task group · one asynchronous child

Run `pnpm bench task-group`. At e8620ba with the #171 changes, Node.js v26.15.1
on Apple M2, darwin 27.3.0 arm64, three rounds gave these medians, ranges and
estimated allocations. Each case starts one immediately successful asynchronous
call and returns `value` after waiting. Native composition takes a fixed list.
`Promise.all` can reject early and `Promise.allSettled` collects outcomes.
The group supports reentrant registration, cancellation and interruptible joins
while owning work through completion. The child does not read its context.

| Library            | µs/op |       Range | KB/op |
| ------------------ | ----: | ----------: | ----: |
| Promise.all        | 0.198 | 0.193–0.205 | 1.163 |
| Promise.allSettled | 0.295 | 0.291–0.301 | 1.275 |
| resilience         | 0.543 | 0.536–0.547 | 1.562 |

## Task group failures

Run `pnpm bench task-group task-group-failure`. Measured for #172 at d282d18 against 504e20b, on
Node.js v26.15.1, Apple M2, darwin 27.3.0 arm64. The one-minute load average was 7 to 9, but
`Promise.all` took 0.189–0.192 µs, no slower than in the earlier record.

One asynchronous child that succeeds (`task-group`). Six pairs alternated which revision ran first.
Instructions are the difference between runs of 2,500,000 and 500,000 groups with
`node --single-threaded`, from `/usr/bin/time -l`, three times each.

| Revision | µs/op |       Range | KB/op | Instructions/op |
| -------- | ----: | ----------: | ----: | --------------: |
| 504e20b  | 0.499 | 0.494–0.502 | 1.559 |   13,650–13,683 |
| d282d18  | 0.502 | 0.497–0.506 | 1.637 |   12,304–12,317 |

The median paired time ratio was 1.007 and allocation rose by 5%, so neither reached a trigger. The
extra memory holds each child's place in spawn order and the group's failure state.

One of two children fails and the other rejects once it is aborted (`task-group-failure`), three
rounds at 6a5731a. The hand-written version shares an `AbortController` and awaits `Promise.allSettled`. It
does not close to new work, combine independent failures or report to a disposal.

| Library      | µs/op |       Range | KB/op |
| ------------ | ----: | ----------: | ----: |
| hand-written | 0.952 | 0.945–0.959 | 3.408 |
| resilience   | 2.162 | 2.160–2.411 | 6.264 |

## Singleflight

Run `pnpm bench flight-reuse flight-independent flight-shared`. Every row runs the first caller's asynchronous
callback, gives concurrent callers of the key the same outcome and forgets the key once the callback finishes.
`flight-reuse` cycles through 10 keys one call at a time, so nobody shares. `flight-independent` runs 1,000 keys
at once. `flight-shared` gives one key 1,000 callers.

The hand-written map and `p-memoize`, with its cache disabled, return one promise to every caller. No caller can
stop waiting, and the work gets no signal. `p-memoize` also delays the callback by a microtask. `Singleflight`
gives each caller its own promise, which a signal, scope or deadline can end without disturbing the others, and
gives the work a cancellation scope that belongs to no caller. In the `reads signal` rows the work checks its
signal. The `scope` and `signal` rows pass a live interruption source with each call.

Revision 202b596fe14ca6428822a0d4fe16107c1c481558

Node.js v26.15.1, Apple M2, darwin 27.3.0 arm64

Each cell gives the first and second run. The load average was between 4.2 and 5.4 and the second run was slower
throughout, so compare rows only within a run.

| Scenario             | Library                   |         µs/op |                     Range |         KB/op |
| -------------------- | ------------------------- | ------------: | ------------------------: | ------------: |
| `flight-reuse`       | hand-written              | 0.192 / 0.218 | 0.191–0.195 / 0.217–0.231 | 0.963 / 0.963 |
| `flight-reuse`       | p-memoize (no cache)      | 0.210 / 0.232 | 0.207–0.211 / 0.231–0.232 | 1.109 / 1.109 |
| `flight-reuse`       | resilience                | 0.620 / 0.713 | 0.620–0.634 / 0.713–0.714 | 1.964 / 1.968 |
| `flight-reuse`       | resilience (scope)        | 0.812 / 0.977 | 0.809–0.818 / 0.944–1.302 | 2.594 / 2.595 |
| `flight-reuse`       | resilience (signal)       | 0.953 / 1.102 | 0.952–0.955 / 1.101–1.121 | 3.373 / 3.371 |
| `flight-reuse`       | resilience (reads signal) | 0.986 / 1.157 | 0.980–0.990 / 1.140–1.217 | 2.355 / 2.355 |
| `flight-independent` | hand-written              | 0.233 / 0.259 | 0.232–0.252 / 0.259–0.292 | 1.008 / 1.008 |
| `flight-independent` | p-memoize (no cache)      | 0.259 / 0.288 | 0.258–0.262 / 0.281–0.308 | 1.154 / 1.154 |
| `flight-independent` | resilience                | 0.665 / 0.772 | 0.665–0.666 / 0.741–0.812 | 2.021 / 2.021 |
| `flight-independent` | resilience (scope)        | 0.861 / 1.019 | 0.850–0.866 / 0.989–1.348 | 2.544 / 2.547 |
| `flight-independent` | resilience (signal)       | 0.943 / 1.072 | 0.937–0.947 / 1.052–1.161 | 2.809 / 2.808 |
| `flight-independent` | resilience (reads signal) | 1.020 / 1.175 | 1.019–1.028 / 1.163–1.208 | 2.381 / 2.382 |
| `flight-shared`      | hand-written              | 0.063 / 0.068 | 0.062–0.063 / 0.068–0.069 | 0.210 / 0.210 |
| `flight-shared`      | p-memoize (no cache)      | 0.075 / 0.080 | 0.075–0.075 / 0.080–0.083 | 0.387 / 0.387 |
| `flight-shared`      | resilience                | 0.222 / 0.271 | 0.222–0.223 / 0.258–0.299 | 0.695 / 0.691 |
| `flight-shared`      | resilience (reads signal) | 0.225 / 0.271 | 0.224–0.229 / 0.258–0.274 | 0.748 / 0.749 |
| `flight-shared`      | resilience (scope)        | 0.413 / 0.482 | 0.409–0.423 / 0.479–0.509 | 1.249 / 1.247 |
| `flight-shared`      | resilience (signal)       | 0.490 / 0.576 | 0.487–0.494 / 0.559–0.592 | 1.525 / 1.526 |

A flight that nobody shares costs 0.4 to 0.5 µs and 1 KB more than the hand-written map, for its scope, its set of
callers and the caller's own promise. Each caller that joins costs about 0.2 µs and 0.5 KB more, mostly for
that promise. Creating the scope only when the work reads its signal allocated 7% less in `flight-reuse` without a
clear gain in time, which did not justify a separate case for work that first reads its signal after the flight.

The existing primitives and execution packages have not changed, so their scenarios were not measured again.

`flight-abandoned` and `flight-closed` cover the abandonment and draining paths added in #182. `flight-crowd` gives
one key 10,000 callers and `flight-unique` uses a new object key for each call. The
[exit measurements](#phase-5-exit-measurements) record them.

## Concurrent resource acquisition (#176)

Run `pnpm bench pool-use pool-contended pool-create pool-cancellation`. `pool-contended` shares one warm resource
between 1,000 callers queued at once. `pool-create` starts from an empty pool, creates a resource asynchronously,
borrows it once and discards it. `pool-cancellation` queues 10,000 callers for a borrowed resource, each with its
own interruption source, then interrupts them newest first. The times include creating the source.

The hand-written pool for `pool-contended` hands its resource over through an array of promise resolvers. It
cannot create, retire, close or let a caller leave. For `pool-create` the hand-written row only creates and uses
the resource, with no pool. For `pool-cancellation` it is the queue from
[Cancellation storms](#established-libraries-and-cancellation-storms). `ResourcePool` bounds its resources, checks for
interruption before each handoff, removes interrupted callers in constant time and tracks creation and destruction.
Outside `pool-cancellation` every source stays live, so those rows measure subscribing and detaching. Issue #180
covers other pool implementations.

Revision 0ddf5e65e1a9405c1defcad85ba4b32a95415e7d

Node.js v24.24.0, Apple M2, darwin 27.3.0 arm64

Each cell gives the first and second run. The load average was between 4 and 5.3. Most sections above used
Node.js 26, so do not compare these rows with them.

| Scenario            | Library               |         µs/op |                      Range |         KB/op |
| ------------------- | --------------------- | ------------: | -------------------------: | ------------: |
| `pool-contended`    | hand-written          | 0.241 / 0.232 |  0.208–0.245 / 0.217–0.254 | 1.244 / 1.244 |
| `pool-contended`    | resilience            | 0.316 / 0.304 |  0.313–0.317 / 0.294–0.317 | 2.177 / 2.178 |
| `pool-contended`    | resilience (scope)    | 0.555 / 0.519 |  0.470–0.623 / 0.516–0.552 | 2.754 / 2.755 |
| `pool-contended`    | resilience (signal)   | 0.660 / 0.642 |  0.643–0.709 / 0.628–0.707 | 2.950 / 2.952 |
| `pool-create`       | hand-written          | 0.130 / 0.127 |  0.121–0.140 / 0.119–0.139 | 0.817 / 0.818 |
| `pool-create`       | resilience            | 0.678 / 0.625 |  0.573–0.699 / 0.569–0.651 | 3.576 / 3.577 |
| `pool-create`       | resilience (scope)    | 0.908 / 0.793 |  0.709–0.909 / 0.721–0.852 | 4.186 / 4.255 |
| `pool-create`       | resilience (signal)   | 1.249 / 1.230 |  1.060–1.389 / 1.076–1.255 | 5.111 / 5.137 |
| `pool-cancellation` | hand-written (signal) | 1.394 / 1.475 |  1.155–1.425 / 1.327–1.510 | 2.199 / 2.211 |
| `pool-cancellation` | resilience (scope)    | 1.418 / 1.305 |  1.170–1.427 / 1.278–1.409 | 3.499 / 3.511 |
| `pool-cancellation` | resilience (signal)   | 5.609 / 5.943 | 5.007–5.627 / 5.771–10.764 | 6.036 / 6.024 |

A contended handoff costs about 0.07 µs and 0.9 KB more than the hand-written one. Creating and discarding a
resource costs about 0.5 µs, little beside opening a real connection.

### Warm borrowing

The pool no longer builds on a semaphore, so `pool-use` was compared with
f932442440d07e9b913cf41f09f315438f4500d5 in three pairs, alternating which ran first, at a load average
between 4 and 4.6. Each time is the median of the three runs in µs/op, and each ratio is the median of the
paired ratios.

| Library            | Before | After | Time ratio | Ratio range |         KB/op | KB ratio |
| ------------------ | -----: | ----: | ---------: | ----------: | ------------: | -------: |
| hand-written       |  0.107 | 0.094 |       0.88 |   0.83–1.06 | 0.673 / 0.673 |     1.00 |
| resilience         |  0.202 | 0.134 |       0.67 |   0.64–0.70 | 1.507 / 1.027 |     0.68 |
| resilience (lease) |  0.207 | 0.179 |       0.88 |   0.86–0.95 | 1.406 / 1.211 |     0.86 |

No row reached a trigger. A callback saves the permit and two suspensions, well beyond the drift of the
hand-written row. The time saved by a manual lease is within that drift, but its allocation is lower. The source of
the other primitives has not changed, so their scenarios were not measured again.

## Pool comparisons

The [exit measurements](#phase-5-exit-measurements) record these scenarios.

Run `pnpm bench pool-use pool-validate pool-replace pool-create pool-contended`. Each process checks one successful work call before timing, warming the reusable slot. No row performs external I/O.

- `pool-use` skips validation. The handwritten stack returns its single resource in a finally block. Resilience compares callback ownership, explicit release and asynchronous disposal with `await using`. Both lease paths guard access after release. generic-pool 3.9.0 offers callback use and explicit acquire/release of the raw resource. Its callback starts release on success and destroys on rejection. The explicit row awaits release.
- `pool-validate` passes an asynchronous check. In `pool-replace` each recycled candidate fails. Handwritten code drops it and creates another. Resilience retires it while accounting for capacity and trusts the fresh result. generic-pool tests fresh resources too, so its factory marks them fresh for one successful check. This adds a check per replacement.
- `pool-create` uses an asynchronous factory every time. The handwritten row drops the result, Resilience invalidates the lease and generic-pool explicitly destroys the borrowed resource. Its destroy callback resolves immediately. No comparison exercises failed cleanup or quarantine.
- `pool-contended` queues 1,000 calls on one slot. All three serialize work. The handwritten FIFO has no cancellation or lifecycle management. generic-pool uses its default priority queue and raw resources. Only Resilience exercises live scope and signal subscriptions. This measures throughput across a batch.

Tarn checks resources on acquisition and schedules idle reaping. generic-pool allows a validation-free callback path and explicit destruction on the same pool API, so it supplies the comparison here.

## Phase 5 exit measurements

Measured for [#187](https://github.com/jtmthf/resilience/issues/187) on Node.js v26.15.1, Apple M2, darwin 27.3.0
arm64, on mains power with no other builds or tests running. The one-minute load average was mostly between 2 and 4.
It was still falling from earlier work during the first execution pair, from 9.7, and the first signal pair, from 8.6.
The second and third latch pairs ran at 4.2 to 5.8.

Each comparison alternates which revision runs first. Times are the median of the runs in µs/op, and each ratio is the
median of the paired ratios.

### Execution scenarios

Five pairs compare the Phase 4 baseline, 829fa5708b629dee7966894108f12661ebbd6e6e, with
9b7bff6929c1fffb9ef9bf667625ca6e33605943. The harness of the older revision rounds to two decimals of a microsecond
and one of a kilobyte, so ratios of small values are coarse. The hand-written rows show the same effect.

| Scenario   | Library      | Before | After | Time ratio | Ratio range |         KB/op | KB ratio |
| ---------- | ------------ | -----: | ----: | ---------: | ----------: | ------------: | -------: |
| `retry`    | hand-written |  0.090 | 0.090 |       1.00 |   0.99–1.01 | 0.500 / 0.529 |     1.06 |
| `retry`    | resilience   |  0.120 | 0.123 |       1.03 |   1.02–1.03 | 0.700 / 0.741 |     1.06 |
| `timeout`  | hand-written |  0.480 | 0.474 |       0.99 |   0.97–1.02 | 2.100 / 2.116 |     1.01 |
| `timeout`  | resilience   |  1.730 | 1.750 |       1.01 |   0.99–1.01 | 6.400 / 6.519 |     1.02 |
| `fallback` | hand-written |  0.360 | 0.365 |       1.01 |   1.01–1.02 | 0.500 / 0.468 |     0.94 |
| `fallback` | resilience   |  0.440 | 0.441 |       1.00 |   0.98–1.00 | 1.100 / 1.093 |     0.99 |
| `pipeline` | hand-written |  0.540 | 0.531 |       0.98 |   0.98–0.99 | 2.700 / 2.758 |     1.02 |
| `pipeline` | resilience   |  2.110 | 2.128 |       1.01 |   1.00–1.01 | 8.000 / 8.082 |     1.01 |
| `recovery` | hand-written |  4.220 | 4.160 |       0.99 |   0.99–1.02 | 2.700 / 2.692 |     1.00 |
| `recovery` | resilience   |  4.340 | 4.373 |       1.01 |   1.00–1.02 | 3.900 / 3.887 |     1.00 |

No row reached a trigger. Throughput of `recovery` is unchanged.

### Regressions found and reduced

The first comparison, at 9b7bff6, confirmed regressions in established paths that no pull request had reported. The
queue that keeps listeners from nesting ([#218](https://github.com/jtmthf/resilience/issues/218)) allocated two arrays
for each `set()` or notification and a closure for each predicate. Singleflight allocated an object for each constant
state. Revision c2fe23c allocates
those only when a listener requests more work, and shares the constants. That clears the three signal rows below. The
other four still reach a trigger.

| Scenario                  | Library            | Time ratio before the fix | After it |
| ------------------------- | ------------------ | ------------------------: | -------: |
| `condition-mixed`         | resilience         |                      1.40 |     1.06 |
| `condition-plain`         | resilience         |                      1.12 |     1.05 |
| `signal-wake`             | resilience         |                      1.15 |     1.02 |
| `signal-interruptible`    | resilience (scope) |                      1.11 |     1.04 |
| `signal-auto-reset-queue` | resilience         |                      1.08 |     0.98 |
| `latch`                   | resilience         |                      1.17 |     1.13 |
| `flight-reuse`            | resilience         |                      1.10 |     1.07 |

### Established synchronization paths

Three pairs each compare c2fe23c, which holds the fixes, with the revision that first had the scenarios: e030814 for
signals and conditions, f932442 for latches and task groups, and 202b596 for singleflight.

| Scenario                  | Library                       | Before | After | Time ratio | Ratio range |         KB/op | KB ratio |
| ------------------------- | ----------------------------- | -----: | ----: | ---------: | ----------: | ------------: | -------: |
| `condition-plain`         | resilience                    |  0.133 | 0.140 |       1.05 |   1.01–1.06 | 1.035 / 1.082 |     1.05 |
| `condition-plain`         | hand-written                  |  0.139 | 0.140 |       1.01 |   0.99–1.02 | 1.050 / 1.049 |     1.00 |
| `condition-mixed`         | hand-written                  |  0.178 | 0.176 |       0.99 |   0.98–1.00 | 0.896 / 0.896 |     1.00 |
| `condition-mixed`         | resilience                    |  0.296 | 0.317 |       1.06 |   1.06–1.09 | 1.037 / 1.084 |     1.05 |
| `signal-set`              | resilience                    |  0.084 | 0.083 |       0.99 |   0.98–1.01 | 0.562 / 0.562 |     1.00 |
| `signal-set`              | resilience (signal and scope) |  0.088 | 0.090 |       1.03 |   0.97–1.03 | 0.563 / 0.562 |     1.00 |
| `signal-wake`             | hand-written                  |  0.109 | 0.109 |       1.00 |   0.98–1.01 | 0.818 / 0.818 |     1.00 |
| `signal-wake`             | resilience                    |  0.153 | 0.157 |       1.02 |   1.01–1.05 | 1.279 / 1.222 |     0.96 |
| `signal-interruptible`    | resilience (scope)            |  0.274 | 0.284 |       1.04 |   1.03–1.04 | 1.871 / 1.824 |     0.97 |
| `signal-interruptible`    | resilience (signal)           |  0.472 | 0.478 |       1.01 |   1.01–1.03 | 2.682 / 2.625 |     0.98 |
| `signal-interruptible`    | resilience (signal and scope) |  0.525 | 0.536 |       1.02 |   1.01–1.03 | 2.810 / 2.756 |     0.98 |
| `signal-auto-reset`       | resilience                    |  0.219 | 0.218 |       1.00 |   1.00–1.00 | 1.261 / 1.261 |     1.00 |
| `signal-auto-reset`       | resilience (scope)            |  0.329 | 0.334 |       1.02 |   1.00–1.02 | 1.843 / 1.856 |     1.01 |
| `signal-auto-reset-queue` | resilience                    |  0.446 | 0.439 |       0.98 |   0.98–0.99 | 1.357 / 1.358 |     1.00 |
| `signal-auto-reset-queue` | resilience (scope)            |  0.705 | 0.728 |       1.03 |   0.97–1.05 | 1.937 / 1.937 |     1.00 |
| `task-group`              | resilience                    |  0.490 | 0.494 |       1.01 |   1.00–1.01 | 1.559 / 1.638 |     1.05 |
| `latch`                   | hand-written                  |  0.105 | 0.104 |       0.99 |   0.99–0.99 | 0.802 / 0.801 |     1.00 |
| `latch`                   | resilience                    |  0.166 | 0.189 |       1.13 |   1.12–1.15 | 1.528 / 1.633 |     1.07 |
| `latch`                   | resilience (scope)            |  0.294 | 0.311 |       1.06 |   1.05–1.06 | 2.131 / 2.235 |     1.05 |
| `latch`                   | resilience (signal)           |  0.488 | 0.518 |       1.05 |   1.05–1.07 | 2.935 / 3.040 |     1.04 |
| `latch-shared`            | hand-written                  |  0.101 | 0.101 |       1.00 |   1.00–1.00 | 0.570 / 0.570 |     1.00 |
| `latch-shared`            | resilience                    |  0.183 | 0.182 |       0.99 |   0.99–0.99 | 1.142 / 1.141 |     1.00 |
| `latch-shared`            | resilience (scope)            |  0.370 | 0.371 |       1.00 |   1.00–1.00 | 1.651 / 1.650 |     1.00 |
| `latch-shared`            | resilience (signal)           |  0.452 | 0.452 |       1.00 |   1.00–1.00 | 1.918 / 1.915 |     1.00 |
| `flight-reuse`            | hand-written                  |  0.195 | 0.199 |       1.02 |   1.01–1.05 | 0.963 / 0.963 |     1.00 |
| `flight-reuse`            | resilience                    |  0.617 | 0.662 |       1.07 |   1.06–1.08 | 1.965 / 2.089 |     1.06 |
| `flight-reuse`            | resilience (scope)            |  0.811 | 0.860 |       1.06 |   1.05–1.07 | 2.591 / 2.717 |     1.05 |
| `flight-reuse`            | resilience (signal)           |  0.942 | 1.045 |       1.11 |   1.11–1.12 | 3.364 / 3.483 |     1.04 |
| `flight-reuse`            | resilience (reads signal)     |  0.978 | 1.009 |       1.03 |   1.03–1.04 | 2.353 / 2.481 |     1.05 |
| `flight-independent`      | hand-written                  |  0.234 | 0.236 |       1.01 |   1.01–1.01 | 1.008 / 1.008 |     1.00 |
| `flight-independent`      | resilience                    |  0.665 | 0.566 |       0.84 |   0.83–0.86 | 2.017 / 2.124 |     1.05 |
| `flight-independent`      | resilience (scope)            |  0.865 | 0.757 |       0.88 |   0.87–0.88 | 2.542 / 2.658 |     1.05 |
| `flight-independent`      | resilience (signal)           |  0.939 | 0.808 |       0.86 |   0.86–0.87 | 2.804 / 2.922 |     1.04 |
| `flight-independent`      | resilience (reads signal)     |  1.022 | 0.935 |       0.92 |   0.91–0.92 | 2.374 / 2.482 |     1.05 |
| `flight-shared`           | hand-written                  |  0.063 | 0.062 |       1.00 |   0.98–1.00 | 0.210 / 0.210 |     1.00 |
| `flight-shared`           | resilience                    |  0.224 | 0.207 |       0.93 |   0.92–0.93 | 0.688 / 0.771 |     1.12 |
| `flight-shared`           | resilience (reads signal)     |  0.226 | 0.212 |       0.94 |   0.93–0.94 | 0.745 / 0.829 |     1.11 |
| `flight-shared`           | resilience (scope)            |  0.413 | 0.364 |       0.88 |   0.88–0.88 | 1.245 / 1.319 |     1.06 |
| `flight-shared`           | resilience (signal)           |  0.492 | 0.434 |       0.88 |   0.88–0.89 | 1.512 / 1.591 |     1.05 |

The code behind the remaining rows is the same at 9b7bff6, which three pairs each compare with e030814 for permits and
semaphores, f932442 for locks, barriers and keyed mutexes, and 0ddf5e6 for the pool. `pool-use` compares with f932442,
where the pool still ran on a semaphore.

| Scenario                       | Library               | Before | After | Time ratio | Ratio range |         KB/op | KB ratio |
| ------------------------------ | --------------------- | -----: | ----: | ---------: | ----------: | ------------: | -------: |
| `permit`                       | hand-written          |  0.042 | 0.042 |       1.00 |   0.98–1.02 | 0.097 / 0.097 |     1.00 |
| `permit`                       | resilience            |  0.048 | 0.047 |       1.00 |   0.92–1.02 | 0.137 / 0.137 |     1.00 |
| `semaphore`                    | hand-written          |  0.088 | 0.086 |       0.98 |   0.98–1.01 | 0.529 / 0.529 |     1.00 |
| `semaphore`                    | resilience            |  0.092 | 0.094 |       1.02 |   0.99–1.03 | 0.586 / 0.586 |     1.00 |
| `semaphore-contended`          | hand-written          |  0.184 | 0.183 |       0.99 |   0.98–1.01 | 1.035 / 1.035 |     1.00 |
| `semaphore-contended`          | resilience            |  0.226 | 0.228 |       1.01 |   1.00–1.02 | 1.835 / 1.835 |     1.00 |
| `semaphore-contended`          | resilience (scope)    |  0.409 | 0.416 |       1.02 |   1.00–1.03 | 2.412 / 2.375 |     0.98 |
| `semaphore-contended`          | resilience (signal)   |  0.490 | 0.500 |       1.02 |   1.01–1.02 | 2.647 / 2.647 |     1.00 |
| `semaphore-cancellation`       | hand-written (signal) |  0.754 | 0.748 |       0.98 |   0.98–1.02 | 2.038 / 2.037 |     1.00 |
| `semaphore-cancellation`       | resilience (scope)    |  1.200 | 1.181 |       0.98 |   0.97–0.98 | 3.507 / 3.508 |     1.00 |
| `semaphore-cancellation`       | resilience (signal)   |  3.846 | 3.874 |       1.01 |   0.99–1.02 | 5.737 / 5.777 |     1.01 |
| `semaphore-weighted`           | hand-written          |  0.091 | 0.092 |       1.01 |   0.99–1.06 | 0.562 / 0.545 |     0.97 |
| `semaphore-weighted`           | resilience            |  0.092 | 0.094 |       1.02 |   1.01–1.04 | 0.587 / 0.603 |     1.03 |
| `semaphore-weighted-contended` | hand-written          |  0.198 | 0.198 |       1.00 |   0.99–1.01 | 1.075 / 1.059 |     0.99 |
| `semaphore-weighted-contended` | resilience            |  0.238 | 0.248 |       1.04 |   1.03–1.05 | 1.867 / 1.899 |     1.02 |
| `semaphore-weighted-contended` | resilience (scope)    |  0.430 | 0.436 |       1.02 |   0.99–1.02 | 2.385 / 2.428 |     1.02 |
| `semaphore-resize`             | hand-written          |  0.176 | 0.176 |       1.00 |   1.00–1.01 | 1.091 / 1.074 |     0.98 |
| `semaphore-resize`             | resilience            |  0.230 | 0.231 |       1.00 |   0.99–1.01 | 1.805 / 1.806 |     1.00 |

| Scenario          | Library                | Before | After | Time ratio | Ratio range |         KB/op | KB ratio |
| ----------------- | ---------------------- | -----: | ----: | ---------: | ----------: | ------------: | -------: |
| `mutex`           | resilience             |  0.094 | 0.093 |       1.00 |   0.99–1.01 | 0.586 / 0.586 |     1.00 |
| `mutex`           | hand-written           |  0.093 | 0.093 |       1.00 |   0.97–1.02 | 0.561 / 0.561 |     1.00 |
| `mutex`           | resilience (Semaphore) |  0.094 | 0.094 |       1.00 |   0.98–1.01 | 0.586 / 0.586 |     1.00 |
| `mutex-acquire`   | hand-written           |  0.077 | 0.078 |       1.01 |   1.00–1.01 | 0.449 / 0.449 |     1.00 |
| `mutex-acquire`   | resilience             |  0.098 | 0.097 |       0.98 |   0.98–1.00 | 0.546 / 0.546 |     1.00 |
| `mutex-acquire`   | resilience (using)     |  0.205 | 0.205 |       1.00 |   0.99–1.02 | 0.827 / 0.827 |     1.00 |
| `mutex-contended` | hand-written           |  0.183 | 0.185 |       1.01 |   0.98–1.02 | 1.035 / 1.035 |     1.00 |
| `mutex-contended` | resilience             |  0.228 | 0.228 |       1.00 |   1.00–1.00 | 1.835 / 1.835 |     1.00 |
| `mutex-contended` | resilience (Semaphore) |  0.227 | 0.227 |       1.00 |   1.00–1.00 | 1.835 / 1.835 |     1.00 |
| `mutex-contended` | resilience (scope)     |  0.411 | 0.422 |       1.03 |   1.00–1.05 | 2.359 / 2.374 |     1.01 |
| `mutex-contended` | resilience (signal)    |  0.496 | 0.497 |       1.00 |   1.00–1.01 | 2.647 / 2.647 |     1.00 |
| `pool-use`        | hand-written           |  0.092 | 0.092 |       0.99 |   0.99–1.02 | 0.538 / 0.537 |     1.00 |
| `pool-use`        | resilience (lease)     |  0.166 | 0.182 |       1.10 |   1.09–1.10 | 0.830 / 0.771 |     0.93 |
| `pool-use`        | resilience             |  0.172 | 0.148 |       0.87 |   0.86–0.87 | 0.894 / 0.739 |     0.83 |
| `lock-read`       | hand-written           |  0.092 | 0.089 |       0.98 |   0.97–1.00 | 0.562 / 0.545 |     0.97 |
| `lock-read`       | resilience             |  0.094 | 0.096 |       1.00 |   0.99–1.02 | 0.603 / 0.603 |     1.00 |
| `lock-read`       | resilience (Semaphore) |  0.095 | 0.093 |       0.98 |   0.98–0.99 | 0.604 / 0.603 |     1.00 |
| `lock-write`      | hand-written           |  0.090 | 0.090 |       1.01 |   0.98–1.01 | 0.562 / 0.545 |     0.97 |
| `lock-write`      | resilience (Semaphore) |  0.095 | 0.095 |       1.00 |   0.98–1.01 | 0.603 / 0.603 |     1.00 |
| `lock-write`      | resilience             |  0.096 | 0.095 |       1.00 |   0.99–1.01 | 0.603 / 0.603 |     1.00 |
| `lock-contended`  | hand-written           |  0.196 | 0.194 |       1.00 |   0.99–1.01 | 1.073 / 1.057 |     0.99 |
| `lock-contended`  | resilience (Semaphore) |  0.247 | 0.247 |       1.00 |   1.00–1.00 | 1.891 / 1.891 |     1.00 |
| `lock-contended`  | resilience             |  0.251 | 0.251 |       1.00 |   1.00–1.00 | 1.866 / 1.862 |     1.00 |
| `lock-contended`  | resilience (scope)     |  0.441 | 0.448 |       1.02 |   1.01–1.04 | 2.450 / 2.469 |     1.01 |
| `lock-contended`  | resilience (signal)    |  0.531 | 0.531 |       1.01 |   0.99–1.01 | 2.722 / 2.736 |     1.01 |
| `barrier`         | hand-written           |  0.128 | 0.128 |       1.00 |   0.98–1.01 | 0.802 / 0.802 |     1.00 |
| `barrier`         | resilience             |  0.200 | 0.202 |       1.01 |   1.00–1.02 | 1.689 / 1.688 |     1.00 |
| `barrier`         | resilience (scope)     |  0.346 | 0.346 |       1.00 |   0.99–1.02 | 2.260 / 2.261 |     1.00 |
| `barrier`         | resilience (signal)    |  0.543 | 0.544 |       1.00 |   0.99–1.01 | 3.063 / 3.062 |     1.00 |
| `barrier-shared`  | hand-written           |  0.101 | 0.101 |       1.00 |   0.99–1.00 | 0.570 / 0.570 |     1.00 |
| `barrier-shared`  | resilience             |  0.162 | 0.160 |       0.99 |   0.98–1.01 | 1.076 / 1.076 |     1.00 |
| `barrier-shared`  | resilience (scope)     |  0.330 | 0.328 |       0.99 |   0.99–1.00 | 1.572 / 1.572 |     1.00 |
| `barrier-shared`  | resilience (signal)    |  0.423 | 0.424 |       1.00 |   1.00–1.01 | 1.847 / 1.847 |     1.00 |

| Scenario            | Library                   | Before | After | Time ratio | Ratio range |         KB/op | KB ratio |
| ------------------- | ------------------------- | -----: | ----: | ---------: | ----------: | ------------: | -------: |
| `keyed-reuse`       | resilience (kept Mutexes) |  0.108 | 0.111 |       1.03 |   0.99–1.06 | 0.587 / 0.586 |     1.00 |
| `keyed-reuse`       | hand-written              |  0.153 | 0.161 |       1.05 |   1.05–1.06 | 0.771 / 0.770 |     1.00 |
| `keyed-reuse`       | resilience                |  0.177 | 0.183 |       1.03 |   1.01–1.05 | 1.045 / 1.045 |     1.00 |
| `keyed-reuse`       | resilience (signal)       |  0.178 | 0.184 |       1.04 |   1.03–1.05 | 1.077 / 1.077 |     1.00 |
| `keyed-reuse`       | resilience (scope)        |  0.180 | 0.188 |       1.04 |   1.04–1.06 | 1.077 / 1.077 |     1.00 |
| `keyed-independent` | resilience (kept Mutexes) |  0.142 | 0.144 |       1.01 |   1.00–1.02 | 0.699 / 0.699 |     1.00 |
| `keyed-independent` | hand-written              |  0.200 | 0.202 |       1.01 |   1.00–1.03 | 0.816 / 0.816 |     1.00 |
| `keyed-independent` | resilience                |  0.282 | 0.290 |       1.03 |   1.02–1.03 | 1.091 / 1.090 |     1.00 |
| `keyed-independent` | resilience (signal)       |  0.286 | 0.292 |       1.02 |   1.01–1.02 | 1.122 / 1.122 |     1.00 |
| `keyed-independent` | resilience (scope)        |  0.291 | 0.295 |       1.01 |   1.01–1.04 | 1.122 / 1.122 |     1.00 |
| `keyed-contended`   | hand-written              |  0.203 | 0.209 |       1.02 |   1.00–1.03 | 1.055 / 1.055 |     1.00 |
| `keyed-contended`   | resilience                |  0.252 | 0.248 |       0.98 |   0.97–1.00 | 1.916 / 1.877 |     0.98 |
| `keyed-contended`   | resilience (kept Mutexes) |  0.264 | 0.263 |       1.00 |   0.98–1.03 | 1.824 / 1.824 |     1.00 |
| `keyed-contended`   | resilience (scope)        |  0.461 | 0.462 |       1.01 |   0.99–1.01 | 2.415 / 2.414 |     1.00 |
| `keyed-contended`   | resilience (signal)       |  0.544 | 0.539 |       0.99 |   0.98–0.99 | 2.723 / 2.707 |     0.99 |

| Scenario            | Library               | Before | After | Time ratio | Ratio range |         KB/op | KB ratio |
| ------------------- | --------------------- | -----: | ----: | ---------: | ----------: | ------------: | -------: |
| `pool-contended`    | hand-written          |  0.202 | 0.207 |       1.00 |   0.99–1.03 | 1.101 / 1.101 |     1.00 |
| `pool-contended`    | resilience            |  0.268 | 0.306 |       1.13 |   1.11–1.16 | 2.033 / 2.033 |     1.00 |
| `pool-contended`    | resilience (scope)    |  0.460 | 0.511 |       1.07 |   1.04–1.11 | 2.537 / 2.560 |     1.01 |
| `pool-contended`    | resilience (signal)   |  0.541 | 0.590 |       1.06 |   1.05–1.09 | 2.809 / 2.847 |     1.01 |
| `pool-create`       | hand-written          |  0.116 | 0.120 |       1.01 |   0.98–1.06 | 0.682 / 0.682 |     1.00 |
| `pool-create`       | resilience            |  0.561 | 0.652 |       1.13 |   1.11–1.17 | 3.252 / 3.321 |     1.02 |
| `pool-create`       | resilience (scope)    |  0.708 | 0.774 |       1.09 |   1.07–1.10 | 3.889 / 3.906 |     1.00 |
| `pool-create`       | resilience (signal)   |  0.955 | 1.022 |       1.07 |   1.05–1.10 | 4.697 / 4.714 |     1.00 |
| `pool-cancellation` | hand-written (signal) |  0.775 | 0.777 |       1.00 |   0.96–1.01 | 2.038 / 2.038 |     1.00 |
| `pool-cancellation` | resilience (scope)    |  1.224 | 1.173 |       0.96 |   0.94–0.97 | 3.508 / 3.509 |     1.00 |
| `pool-cancellation` | resilience (signal)   |  3.972 | 4.162 |       1.04 |   1.03–1.06 | 5.778 / 5.778 |     1.00 |

`keyed-independent`, which one earlier pair had put at the 5% trigger, takes 3% longer. The other Resilience rows for keyed
mutexes and semaphores stay below every trigger too, as does `deferred`, with a ratio of 1.00. The hand-written map
changed to support weights, so its 5% in `keyed-reuse` is not noise.

### Remaining regressions

These rows still reach a trigger. Each pays for behavior that its base lacked.

| Scenario                             | Change                      | What it pays for                                                                                                                                                                             |
| ------------------------------------ | --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `condition-plain`, `condition-mixed` | 5–6% time, 0.02 µs at most  | A scan that listeners can pause. Without it, enough overdue callers overflowed the stack and some never settled (#218).                                                                      |
| `latch`                              | 5–13% time, 0.03 µs         | The same queue, created with each latch. `latch-shared`, which spreads it over 1,000 callers, is unchanged.                                                                                  |
| `flight-reuse`                       | 6–11% time, 0.04–0.10 µs    | Keeping the key of abandoned work and queueing later callers behind it, so that work never overlaps (#182, [ADR 0026](../../docs/adr/0026-retain-cancelled-flights-until-work-finishes.md)). |
| `flight-shared`                      | 11–12% allocation, 83 bytes | Each caller's place, so that it can leave a flight or its queue in constant time (#182). It takes 6–12% less time.                                                                           |
| `pool-contended`, `pool-create`      | 6–13% time, 0.04–0.09 µs    | Resizing, expiry (#178), quarantine and draining (#179). See [the cost of each merge](#pool-cost-by-merge).                                                                                  |
| `pool-use` with a manual lease       | 10% time, 0.02 µs           | The same. It allocates 7% less, and callback use takes 13% less time than on the semaphore.                                                                                                  |

Contended throughput falls by 12% in `pool-contended`, which is also over its 10% trigger.

Alternatives considered:

- **Conditions.** Letting operations nest restores the old time and the stack overflow. Calling predicates through a
  closure or a second `try` block was slower.
- **Flights.** Sharing one place object between the callers of a flight would save about 28 bytes for each. It was not
  tried, because shared flights already take less time than before and it would not help a flight with one caller.
- **Pool and latch.** Summing the pool's slots without its destructions, which every return reads, gave no gain and
  was dropped. Creating the listener queue of a latch on demand would need a second path through each state change to save
  0.02 µs. Neither cost is visible beside the I/O that these primitives coordinate.

#### Pool cost by merge

One pass over the merges that changed the pool, each time the median of three processes in µs/op. Small steps are within
the noise. Warming, resizing and expiry (#178) added 5–7% and draining and quarantine (#179) 3–5%. By itself #178 crossed
the 5% trigger, but its measurements were deferred to this ticket.

| Merge   | Adds       | `pool-contended` | `pool-create` | `pool-use` (lease) |
| ------- | ---------- | ---------------: | ------------: | -----------------: |
| ce0dd24 | #176       |            0.267 |         0.552 |              0.164 |
| e17435c | #178       |            0.280 |         0.578 |              0.175 |
| d3c2ee8 | #177       |            0.279 |         0.595 |              0.177 |
| 66ea832 | #179       |            0.294 |         0.615 |              0.185 |
| cea2738 | #228, #230 |            0.301 |         0.613 |              0.183 |

### Deferred pool and keyed scenarios

First results for the scenarios of #176–#180, #184 and #185, two runs at 9b7bff6. The
[pool](#pool-comparisons) and [keyed](README.md#reading-the-results) guarantees are listed separately.

| Scenario                     | Library                      |         µs/op |                     Range |           KB/op |
| ---------------------------- | ---------------------------- | ------------: | ------------------------: | --------------: |
| `pool-use`                   | hand-written                 | 0.089 / 0.094 | 0.088–0.094 / 0.091–0.095 |   0.537 / 0.537 |
| `pool-use`                   | resilience                   | 0.148 / 0.147 | 0.145–0.156 / 0.147–0.147 |   0.739 / 0.740 |
| `pool-use`                   | resilience (lease)           | 0.196 / 0.184 | 0.182–0.197 / 0.182–0.185 |   0.771 / 0.771 |
| `pool-use`                   | resilience (await using)     | 0.364 / 0.332 | 0.334–0.376 / 0.331–0.334 |   1.046 / 1.046 |
| `pool-use`                   | generic-pool                 | 0.481 / 0.462 | 0.469–0.496 / 0.449–0.470 |   1.879 / 1.877 |
| `pool-use`                   | generic-pool (release)       | 0.490 / 0.473 | 0.473–0.505 / 0.469–0.478 |   1.815 / 1.813 |
| `pool-validate`              | hand-written                 | 0.126 / 0.125 | 0.125–0.128 / 0.122–0.125 |   0.706 / 0.706 |
| `pool-validate`              | resilience                   | 0.434 / 0.433 | 0.430–0.483 / 0.431–0.435 |   2.585 / 2.585 |
| `pool-validate`              | generic-pool                 | 0.639 / 0.637 | 0.639–0.667 / 0.629–0.645 |   2.784 / 2.783 |
| `pool-replace`               | hand-written                 | 0.167 / 0.156 | 0.155–0.168 / 0.155–0.157 |   0.834 / 0.834 |
| `pool-replace`               | resilience                   | 0.857 / 0.807 | 0.810–0.898 / 0.803–0.809 |   3.889 / 3.886 |
| `pool-replace`               | generic-pool                 | 1.278 / 1.249 | 1.242–1.331 / 1.241–1.277 |   5.852 / 5.848 |
| `pool-contended`             | hand-written                 | 0.202 / 0.197 | 0.196–0.211 / 0.197–0.197 |   1.101 / 1.101 |
| `pool-contended`             | resilience                   | 0.298 / 0.297 | 0.291–0.310 / 0.290–0.298 |   2.033 / 2.033 |
| `pool-contended`             | generic-pool                 | 0.479 / 0.473 | 0.475–0.481 / 0.473–0.474 |   1.981 / 1.981 |
| `pool-contended`             | resilience (scope)           | 0.499 / 0.491 | 0.474–0.527 / 0.490–0.493 |   2.574 / 2.560 |
| `pool-contended`             | resilience (signal)          | 0.561 / 0.563 | 0.556–0.623 / 0.560–0.566 |   2.847 / 2.847 |
| `pool-warm-resize`           | resilience                   | 1.723 / 1.726 | 1.702–1.894 / 1.714–1.740 |   9.194 / 9.200 |
| `pool-expire`                | resilience                   | 4.413 / 4.245 | 4.224–4.460 / 4.165–4.259 | 12.494 / 12.443 |
| `pool-shutdown`              | hand-written                 | 0.263 / 0.264 | 0.261–0.280 / 0.260–0.266 |   1.844 / 1.845 |
| `pool-shutdown`              | resilience                   | 2.624 / 2.496 | 2.498–2.640 / 2.494–2.498 |   8.280 / 8.293 |
| `pool-shutdown`              | resilience (dispose)         | 2.936 / 2.943 | 2.912–3.003 / 2.920–2.957 |   8.604 / 8.614 |
| `pool-reconcile`             | resilience                   | 3.266 / 3.246 | 3.237–3.411 / 3.241–3.285 | 10.010 / 10.014 |
| `pool-reconcile`             | resilience (onDiagnostic)    | 3.305 / 3.271 | 3.134–3.432 / 3.264–3.313 |   9.970 / 9.978 |
| `pool-create`                | hand-written                 | 0.119 / 0.112 | 0.112–0.130 / 0.110–0.116 |   0.682 / 0.682 |
| `pool-create`                | resilience                   | 0.658 / 0.617 | 0.613–0.672 / 0.615–0.617 |   3.321 / 3.322 |
| `pool-create`                | resilience (scope)           | 0.748 / 0.748 | 0.739–0.794 / 0.742–0.777 |   3.905 / 3.905 |
| `pool-create`                | generic-pool                 | 0.919 / 0.896 | 0.904–0.937 / 0.891–0.908 |   4.010 / 4.016 |
| `pool-create`                | resilience (signal)          | 0.989 / 0.984 | 0.987–1.030 / 0.973–0.986 |   4.716 / 4.716 |
| `pool-cancellation`          | hand-written (signal)        | 0.803 / 0.740 | 0.751–0.830 / 0.737–0.768 |   2.037 / 2.038 |
| `pool-cancellation`          | resilience (scope)           | 1.196 / 1.171 | 1.172–1.209 / 1.164–1.184 |   3.509 / 3.550 |
| `pool-cancellation`          | resilience (signal)          | 4.363 / 4.016 | 3.901–4.744 / 4.009–4.069 |   5.778 / 5.778 |
| `keyed-unique`               | hand-written                 | 0.167 / 0.168 | 0.162–0.191 / 0.163–0.171 |   0.826 / 0.826 |
| `keyed-unique`               | resilience (signal)          | 0.193 / 0.189 | 0.191–0.203 / 0.188–0.189 |   1.133 / 1.133 |
| `keyed-unique`               | resilience (scope)           | 0.197 / 0.192 | 0.192–0.199 / 0.191–0.192 |   1.133 / 1.133 |
| `keyed-unique`               | resilience                   | 0.198 / 0.190 | 0.193–0.204 / 0.188–0.197 |   1.100 / 1.101 |
| `keyed-weighted-reuse`       | resilience (kept Semaphores) | 0.117 / 0.120 | 0.112–0.123 / 0.116–0.120 |   0.604 / 0.604 |
| `keyed-weighted-reuse`       | hand-written                 | 0.158 / 0.159 | 0.157–0.164 / 0.156–0.160 |   0.842 / 0.842 |
| `keyed-weighted-reuse`       | resilience (scope)           | 0.190 / 0.192 | 0.186–0.191 / 0.187–0.192 |   1.086 / 1.087 |
| `keyed-weighted-reuse`       | resilience                   | 0.193 / 0.191 | 0.189–0.204 / 0.191–0.196 |   1.127 / 1.126 |
| `keyed-weighted-reuse`       | resilience (signal)          | 0.196 / 0.188 | 0.191–0.206 / 0.187–0.188 |   1.087 / 1.087 |
| `keyed-weighted-reuse`       | async-mutex (kept)           | 0.742 / 0.720 | 0.717–0.788 / 0.717–0.723 |   2.764 / 2.763 |
| `keyed-weighted-independent` | resilience (kept Semaphores) | 0.161 / 0.153 | 0.152–0.161 / 0.151–0.154 |   0.826 / 0.826 |
| `keyed-weighted-independent` | hand-written                 | 0.215 / 0.212 | 0.212–0.216 / 0.212–0.213 |   0.888 / 0.888 |
| `keyed-weighted-independent` | resilience (signal)          | 0.321 / 0.295 | 0.293–0.329 / 0.293–0.298 |   1.139 / 1.139 |
| `keyed-weighted-independent` | resilience (scope)           | 0.322 / 0.291 | 0.295–0.333 / 0.291–0.299 |   1.195 / 1.138 |
| `keyed-weighted-independent` | resilience                   | 0.323 / 0.310 | 0.306–0.339 / 0.307–0.310 |   1.195 / 1.194 |
| `keyed-weighted-independent` | async-mutex (kept)           | 0.795 / 0.790 | 0.793–0.859 / 0.788–0.790 |   2.883 / 2.882 |
| `keyed-weighted-contended`   | hand-written                 | 0.224 / 0.223 | 0.214–0.233 / 0.216–0.225 |   1.125 / 1.125 |
| `keyed-weighted-contended`   | resilience (kept Semaphores) | 0.272 / 0.279 | 0.270–0.292 / 0.275–0.284 |   1.938 / 1.954 |
| `keyed-weighted-contended`   | resilience                   | 0.282 / 0.279 | 0.280–0.294 / 0.278–0.281 |   2.008 / 2.012 |
| `keyed-weighted-contended`   | resilience (scope)           | 0.474 / 0.473 | 0.471–0.480 / 0.469–0.478 |   2.419 / 2.420 |
| `keyed-weighted-contended`   | resilience (signal)          | 0.575 / 0.557 | 0.559–0.608 / 0.555–0.561 |   2.688 / 2.687 |
| `keyed-weighted-contended`   | async-mutex (kept)           | 0.934 / 0.873 | 0.928–0.938 / 0.857–0.931 |   2.925 / 2.925 |

The pool takes less time than generic-pool in every scenario they share, and allocates less except under contention,
where it allocates 3% more. A validated loan costs about 0.3 µs more than the hand-written check. `keyed-unique` shows that new keys cost
the same as [reused ones](#keyed-mutexes). Weights add at most 0.03 µs to a keyed permit, and keyed semaphores
take 0.07 to 0.16 µs more than kept ones for a free key and about the same under contention. Kept ones use memory for
every key.

### Deferred task group and singleflight scenarios

First results for the scenarios of #172–#174, #182 and #185, two runs at c2fe23c. The time is for the whole list or
round of children. Native composition [guarantees less](README.md#reading-the-results).

| Scenario                   | Library                   |               µs/op |                                 Range |             KB/op |
| -------------------------- | ------------------------- | ------------------: | ------------------------------------: | ----------------: |
| `flight-crowd`             | hand-written              |       0.066 / 0.066 |             0.066–0.067 / 0.066–0.066 |     0.210 / 0.210 |
| `flight-crowd`             | p-memoize (no cache)      |       0.078 / 0.078 |             0.078–0.079 / 0.078–0.079 |     0.385 / 0.385 |
| `flight-crowd`             | resilience                |       0.262 / 0.261 |             0.259–0.266 / 0.256–0.264 |     0.798 / 0.798 |
| `flight-crowd`             | resilience (reads signal) |       0.269 / 0.271 |             0.269–0.277 / 0.266–0.277 |     0.852 / 0.855 |
| `flight-crowd`             | resilience (scope)        |       0.613 / 0.600 |             0.595–0.618 / 0.597–0.608 |     1.382 / 1.382 |
| `flight-crowd`             | resilience (signal)       |       0.788 / 0.783 |             0.776–0.788 / 0.783–0.792 |     1.671 / 1.671 |
| `flight-unique`            | hand-written              |       0.203 / 0.203 |             0.201–0.205 / 0.200–0.204 |     1.019 / 1.018 |
| `flight-unique`            | p-memoize (no cache)      |       0.222 / 0.224 |             0.217–0.222 / 0.220–0.226 |     1.164 / 1.164 |
| `flight-unique`            | resilience                |       0.682 / 0.672 |             0.679–0.683 / 0.670–0.688 |     2.149 / 2.146 |
| `flight-unique`            | resilience (scope)        |       0.878 / 0.881 |             0.873–0.881 / 0.875–0.882 |     2.772 / 2.774 |
| `flight-unique`            | resilience (reads signal) |       1.047 / 1.055 |             1.044–1.060 / 1.038–1.056 |     2.538 / 2.538 |
| `flight-unique`            | resilience (signal)       |       1.087 / 1.067 |             1.055–1.099 / 1.050–1.077 |     3.538 / 3.538 |
| `flight-abandoned`         | hand-written              |       0.328 / 0.325 |             0.326–0.329 / 0.321–0.329 |     1.780 / 1.780 |
| `flight-abandoned`         | resilience (scope)        |       1.626 / 1.643 |             1.620–1.661 / 1.634–1.661 |     6.968 / 6.965 |
| `flight-abandoned`         | resilience (signal)       |       3.835 / 3.955 |             3.826–3.889 / 3.941–3.960 |     9.973 / 9.481 |
| `flight-closed`            | hand-written              |       0.511 / 0.507 |             0.507–0.513 / 0.504–0.508 |     2.726 / 2.725 |
| `flight-closed`            | resilience                |       2.718 / 2.693 |             2.696–2.721 / 2.691–2.729 |     5.796 / 5.811 |
| `task-group-sync`          | Promise.all               |       0.204 / 0.205 |             0.203–0.205 / 0.202–0.208 |     1.210 / 1.211 |
| `task-group-sync`          | Promise.allSettled        |       0.297 / 0.296 |             0.295–0.298 / 0.290–0.298 |     1.324 / 1.323 |
| `task-group-sync`          | resilience                |       0.494 / 0.492 |             0.485–0.497 / 0.488–0.497 |     1.637 / 1.637 |
| `task-group-fan-out-10`    | resilience                |       0.784 / 0.780 |             0.776–0.800 / 0.778–0.787 |     3.875 / 3.876 |
| `task-group-fan-out-10`    | Promise.all               |       0.891 / 0.891 |             0.890–0.893 / 0.891–0.905 |     3.055 / 3.055 |
| `task-group-fan-out-10`    | Promise.allSettled        |       1.764 / 1.736 |             1.731–1.774 / 1.721–1.761 |     4.176 / 4.176 |
| `task-group-fan-out-100`   | resilience                |       3.597 / 3.612 |             3.581–3.599 / 3.593–3.622 |   26.293 / 26.294 |
| `task-group-fan-out-100`   | Promise.all               |       6.279 / 6.245 |             6.269–6.328 / 6.239–6.327 |   21.782 / 21.782 |
| `task-group-fan-out-100`   | Promise.allSettled        |     14.872 / 15.025 |         14.829–14.943 / 14.416–15.284 |   32.989 / 32.989 |
| `task-group-fan-out-1000`  | resilience                |     31.806 / 31.743 |         31.683–32.413 / 31.675–33.421 | 250.005 / 249.974 |
| `task-group-fan-out-1000`  | Promise.all               |     58.435 / 58.316 |         58.200–58.547 / 58.088–58.688 | 209.461 / 209.469 |
| `task-group-fan-out-1000`  | Promise.allSettled        |   145.012 / 144.903 |     144.986–147.021 / 143.197–145.450 | 322.306 / 322.309 |
| `task-group-churn`         | hand-written              |     27.172 / 27.327 |         26.619–27.198 / 26.407–27.411 |   96.426 / 96.426 |
| `task-group-churn`         | resilience                |     53.618 / 53.151 |         51.995–53.663 / 52.379–53.202 | 298.336 / 298.430 |
| `task-group-churn`         | Promise.all               |     57.077 / 57.347 |         56.796–57.184 / 57.055–57.406 | 278.281 / 278.325 |
| `task-group-nested`        | Promise.all               |       9.062 / 9.043 |             9.045–9.195 / 9.030–9.127 |   28.582 / 28.582 |
| `task-group-nested`        | resilience                |     15.349 / 15.606 |         15.247–15.486 / 15.393–15.622 |   56.595 / 56.385 |
| `task-group-nested`        | Promise.allSettled        |     18.911 / 18.706 |         18.658–19.651 / 18.640–18.955 |   40.908 / 40.908 |
| `task-group-cancel`        | resilience                | 2431.172 / 2455.733 | 2384.598–2486.040 / 2417.133–2461.749 | 926.312 / 929.889 |
| `task-group-cancel`        | Promise.allSettled        | 3381.487 / 3380.241 | 3365.129–3387.041 / 3374.695–3384.789 | 988.518 / 989.085 |
| `task-group-failure`       | hand-written              |       0.955 / 0.952 |             0.942–0.969 / 0.952–0.959 |     3.405 / 3.406 |
| `task-group-failure`       | resilience                |       2.176 / 2.159 |             2.173–2.247 / 2.134–2.179 |     6.386 / 6.389 |
| `task-group-track`         | hand-written              |       2.465 / 2.485 |             2.453–2.482 / 2.446–2.488 |     6.805 / 6.827 |
| `task-group-track`         | resilience                |       3.723 / 3.713 |             3.706–3.924 / 3.701–3.715 |   11.081 / 11.033 |
| `task-group-track-failure` | hand-written              |       7.348 / 7.198 |             7.225–7.388 / 7.080–7.207 |   18.953 / 18.872 |
| `task-group-track-failure` | resilience                |     10.321 / 10.269 |         10.224–10.383 / 10.161–10.464 |   25.453 / 25.580 |

A group costs more than `Promise.all` for one child, but takes less time from 10 children up. Nesting costs more than
`Promise.all` and less than `Promise.allSettled`. Tracking an operation adds about 1.2 µs. An abandoned flight costs
1.3 µs more than the hand-written one through a scope, and 3.6 µs more through a signal, which includes creating and
aborting the source. A crowd of 10,000 callers costs about 0.2 µs each beyond the hand-written promise they share.

## Cheaper groups, flights and pools

Measured along with the [cheaper operations](baseline.md#cheaper-operations), in the same way but with three processes for
each time.

| Scenario           | Before (range)         | After (range)          | Speedup |             KB/op |
| ------------------ | ---------------------- | ---------------------- | ------: | ----------------: |
| task-group         | 506 (495–518)          | 320 (316–381)          |   1.58× |     1.640 → 1.321 |
| task-group-nested  | 15,507 (15,492–15,917) | 12,163 (12,063–12,310) |   1.27× |   56.519 → 52.654 |
| task-group-failure | 2,230 (2,187–2,392)    | 1,501 (1,496–1,517)    |   1.49× |     6.432 → 6.038 |
| task-group-churn   | 54,437 (52,444–57,570) | 52,891 (52,702–54,817) |   1.03× | 298.397 → 298.044 |
| flight-reuse       | 661 (656–664)          | 319 (318–321)          |   2.07× |     2.091 → 1.671 |
| flight-unique      | 688 (682–765)          | 342 (327–346)          |   2.01× |     2.146 → 1.727 |
| flight-crowd       | 289 (288–297)          | 278 (277–279)          |   1.04× |     0.797 → 0.800 |
| pool-create        | 625 (617–654)          | 507 (500–508)          |   1.23× |     3.320 → 3.181 |
| pool-replace       | 834 (810–1,028)        | 699 (696–729)          |   1.19× |     3.885 → 3.748 |
| pool-shutdown      | 2,665 (2,590–2,731)    | 1,106 (1,078–1,181)    |   2.41× |     8.293 → 7.303 |

A flight or pool creation spends about 65 ns, and a task group about 130 ns, on
[contexts that can be copied](../../docs/adr/0034-give-per-call-objects-shared-getters.md) without losing their signal.
