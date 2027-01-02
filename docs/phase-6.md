# Phase 6 · Queues and admission control

The [Phase 6 specification](https://github.com/jtmthf/resilience/issues/242) covers [roadmap tasks 49–60](roadmap.md).
The exit criterion is that a service under overload can bound
concurrency and queue growth and keep noisy neighbors from monopolizing capacity.

## Reference workloads

See the [public API review](phase-6-api-review.md) for proposed call sites and open questions.

Use a multi-tenant model gateway to exercise provider limits, interactive requests competing with background
evaluations, weighted generations, retries and work that continues after caller cancellation. Use a shared HTTP
client to check that applying a single concurrency limit stays simple.

## Agreed foundations

Queues carry arbitrary values between producers and consumers. Admission gates decide whether work can execute.
Developers can use either primitive independently of the execution kernel. Policies apply admission to execution.

A gate can admit, wait or reject. A waiting request remains eligible until admitted, rejected or interrupted.
Gates, concurrency limiters and bulkheads use the existing weight convention, defaulting to one. Count waiting
requests separately from the capacity they request. Requests [wait by default](adr/0035-wait-by-default-when-a-limit-is-full.md),
and zero waiting requests refuses at once. Standalone queues may be unbounded.

Bulkheads support keys chosen by the application, including dependency, endpoint, tenant, operation and workload.
Secure global and partition capacity together. Isolation bounds what a partition can consume. Fairness decides
how eligible requests share capacity. Preserve the [semaphore's arrival order](adr/0024-preserve-arrival-order-for-weighted-acquisitions.md)
and [ownership after cancellation](adr/0023-preserve-ownership-after-cancellation.md).

Decisions use local state and explicit configuration and must be deterministic under controlled inputs.
Distributed coordination, persistence, adaptive limits, rate limiting and health-driven admission belong to later phases.

## Packages

Keep synchronization and ownership in `@resiliencejs/sync`. Put queues, scheduling, gates, bulkheads, shedding
and draining primitives in `@resiliencejs/admission`, independent of the execution kernel. Integrate them through
`@resiliencejs/policies`. Measure bundle impact before selecting everyday exports for `@resiliencejs/core`.

## Queues and overflow (49–50)

Use one queue abstraction with convenient constructors. Configure ordering independently of capacity, overflow
and waiting limits. Provide cancellable `enqueue` and `dequeue` and immediate `tryEnqueue` and `tryDequeue`.
Explicit immediate results distinguish an empty queue from a queued `undefined` or `null`.

`dequeue` resolves to the same item result as `tryDequeue` rather than a bare value, because `await` would
unwrap a queued promise. An immediate dequeue reports an empty queue while earlier consumers wait.

Zero capacity requires direct handoff. Bound buffered items, waiting producers and waiting consumers independently.
Reject excess waiters. An interrupted handoff preserves the item in the queue or returns responsibility to the
producer. Ownership transfers on successful dequeue and survives subsequent cancellation.

Default bounded standalone queues to waiting. Also support rejection, dropping the incoming item, evicting the
oldest buffered item, evicting the lowest priority item where priorities exist, and application-defined overflow
strategies. Make every discard observable and let the application recover the item.

Closing stops enqueues and allows buffered items to drain. Disposal ends pending waits and sends remaining items
through the discard mechanism. Both operations are idempotent.

Enqueuing on a closed queue fails with a `ClosedError`, so that a producer cannot overlook that it kept the
value. An immediate dequeue reports `closed` once nothing is left. Discard handling is a callback, and `onEvent`
reports its failures.

Custom overflow strategies receive a read-only view of the incoming item and buffered entries. They can wait,
reject, discard the incoming item or nominate one or more buffered entries for eviction. Validate the entire set
against count and weight limits before removing anything. Commit all evictions and insertion together.
After commit, invoke discard handling once per discarded item and report callback failures separately.

A strategy decides once for each value that would have to wait, including one that waiting producers keep from
fitting. Evicting lets the incoming item pass those producers, because it makes its own space. They keep their order
and use what is left. `enqueue` fulfills whenever the queue took responsibility for the item, as `accepted` or
`discarded`, and rejects whenever the producer keeps it, so refusal is a `QueueFullError`. An immediate enqueue
reports refusal as `full`. Victims that make too little room fail with a `RangeError` and any other invalid action
with a `TypeError`. A strategy cannot enqueue, dequeue, close or
dispose, but can still interrupt waits. An enqueue made synchronously during a delivery can wait for the space
that follows, but any other strategy applies at once.

Serve waiting producers and waiting consumers in FIFO order independently of buffered item ordering.
For positive count capacity, default the waiting producer limit to that capacity and allow an override.
Weight-only and rendezvous queues require an explicit producer limit to enable blocking producers.
Constructing either without one fails, and zero opts out of waiting. An immediate enqueue reports
a full queue as a result, while an excess waiter rejects with a `WaiterLimitError`. Weights that can never fit
fail with a `RangeError`, as they do for a semaphore. Closing also rejects waiting producers, who keep their items.

Async iteration repeatedly dequeues until graceful closure and exhaustion. Leaving a loop ends only that consumer's
participation. Offer a cancellable iterator too. A loop fails if its queue is disposed, because values were lost.

## Priority and fairness (51–52)

Offer FIFO, priority and fair ordering. Higher finite numbers go first, negative values are valid and the default
priority is zero. Also support a custom comparator. Break ties by arrival order. Offer opt-in linear priority aging
based on monotonic waiting time and document the assumptions behind eventual service.

Use weighted deficit round robin across groups with configurable shares. Charge the weight of admitted work.
Measure fairness in admitted capacity units, which can correspond to different amounts of execution time.
Allow priority and aging within each group. Defer deeper scheduling hierarchies.
Reset unused deficit when a group goes idle. Continuously backlogged groups can accumulate enough credit
for their heaviest eligible request.

`fairBy` names the group of an item and `share` the weight that a turn of the group is worth. Both take the item, so
that the key needs no type parameter on `Queue`. The rest of the order applies within each group, including
`order.schedule`. The queue asks it about one group at a time and passes over groups that it holds back, which
gain no credit and lose what is left of a turn that had begun. Otherwise a group that is held back again and again
would save up more than its heaviest item needs. Without the rest, the items of a group leave by arrival.

Rounds in which no group can afford its next item are skipped at once, so weights can be much larger than shares.
Turns and credit change only when an item is delivered. Choosing one changes nothing, because the consumer can still turn
out to be interrupted. A group is forgotten with its last item, and joins behind the others when it returns.
Evicting the lowest priorities refuses `fairBy`, because priorities of different groups are not comparable.
Groups share deliveries and not the capacity of the queue, which bulkheads partition. Snapshots and events count the
groups that have items.

Comparators take two values and optional immutable scheduling metadata such as arrival numbers, weights and
priorities. A negative result places the first value earlier, a positive result places it later and zero preserves
arrival order. Require consistent ordering. Built-in linear aging requires numeric priority. Reject incompatible
options at construction. A custom scheduling strategy can use elapsed time to implement its own aging.

A queue ranks a value when it accepts it, and never compares to deliver, evict or discard one. A priority or
comparison that fails therefore always has an enqueue to blame, which fails without changing the queue. This also
holds for a producer that waited. Only its own call fails, not the one that made space. Interruption is checked before
ranking and not again if the enqueue needs no wait, because reading its sources can run listeners that change the
queue. If ranking interrupts that enqueue, the interruption counts as later and the value is accepted. The metadata counts arrivals
instead of giving their time, so that ordering needs no clock.
A queue without a buffer refuses an order.

`ageByOneEvery` sets the time in which a priority rises by one. Every priority rises at the same rate, so the order
of two buffered items never changes. The queue therefore reads the clock once, as it accepts an item, and gets the
order that comparing all priorities at the single instant of each selection would give. A clock that fails also has an
enqueue to blame. Ranks count nanoseconds of waiting to keep ties exact, up to the safe integers. An item ages from its acceptance.
Comparators cannot age, so their metadata still has no times. Those are left to custom scheduling strategies.

Evicting the lowest priorities never costs an item that ranks as high as the incoming one, by its aged priority. If
the lower ones together free too little, the incoming item is discarded and nothing is evicted. The
strategy needs numeric priorities and refuses a comparator, even one that receives priorities as metadata.

Expose a public strategy for selecting among eligible entries. Require synchronous, deterministic decisions
for ordering and overflow. Prohibit reentrant mutation. A thrown error or invalid selection fails the initiating
operation without changing queue contents or capacity accounting. Preserve application errors. The library
retains control of ownership, interruption, expiration and capacity.
Document progress and starvation guarantees per built-in strategy. Custom strategies own their selection guarantees.

Use one monotonic instant per scheduling decision for aging, expiration and strategy metadata. A strategy can
select an entry, wait for a state change or request a future monotonic wake-up. Reject invalid wake-ups to
prevent busy loops. Recheck interruption before ownership transfers.

If autonomous scheduling fails with no initiating caller to receive the error, mark the affected scheduler as
failed, fail its pending requests with the underlying error and expose the failure through diagnostics.
Preserve existing ownership.

`order.schedule` replaces the other ways to rank items and decides alone, or within one group. A queue asks it only when a consumer could receive an
item. Unlike a priority or comparator, it therefore runs as items leave, so the queue decides early enough to blame
the right call. An enqueue for a waiting consumer decides about the items that the queue would then hold, before it
evicts or accepts any. If that fails, only that enqueue does, also for a producer that waited. A dequeue with nobody
ahead of it decides for itself. No call is to blame for a decision after a handoff, a wake-up or closure. A failure
then ends every wait with the error, including those of producers, and refuses later calls. Closing still
takes effect. The items stay until the queue is disposed, which can recover them.

A decision stands while consumers wait, until the queue changes or the wake-up is due. Only the current decision
can wake the queue. A call starts a replacement timer before committing, so the earlier wake-up stays in effect if
starting its replacement fails. The queue cancels superseded timers and cancels its current timer when nobody
waits. An item accepted for a waiting consumer arrives at the instant of the decision, so
one reading of the clock serves both. The scheduler learns whether the queue is closed, because one that waits
for more items would otherwise hold back the last ones forever. Interruption is checked again after the
decision. That can run listeners that use the queue, but the selected item is still delivered unless it left. With
`fairBy`, the queue also decides again if a call that they made received an item, because that charged a group.

## Queue deadlines (53)

Separate producer waits for space, expiration of accepted items and consumer waits for delivery. Support relative
durations and absolute monotonic deadlines. The earliest applicable limit wins. Measure relative item lifetime
from successful enqueue and relative admission wait from the initial request.

Schedule cleanup at the earliest expiration even when the queue is idle. Check eligibility again before handoff.
Distinguish item expiration, overflow and closure. An admission wait limit produces an admission rejection.
Caller cancellation and inherited deadline expiry remain distinguishable interruptions.
Zero maximum wait allows immediate success only. An expired inherited deadline precludes even immediate acquisition.

`maxWait` bounds one call of `enqueue` or `dequeue`, or each turn of a loop. The deadline of a scope is the absolute
limit of a wait, so a queue needs no option for one. Both are deadlines of one cancellation scope for the wait, which
finds the earliest even if timers are late. Of equal ones, the inherited deadline wins, because it ends more than the
wait. A wait that exceeds its own limit rejects with a `WaitExpiredError`, because the producer keeps its item whenever
`enqueue` rejects. A call that must not wait takes no place among the waiting callers, so it is never refused for
their number.

`item` bounds an accepted item by a `lifetime`, a `deadline` or both. An item that has expired at the moment the
queue would accept it is discarded instead, before anything makes room for it. `enqueue` then fulfills with
`discarded`. This also holds for a producer that waited, whose wait does not depend on the limits of its item. A queue
without a buffer refuses them.

The queue passes expired items to discard handling with the reason `expired`. One timer covers all of them and is never
later than the first. It can be earlier if that item left, which saves restarting it for each delivery. Timers can be
late, so the queue also looks for expired items before a handoff, before an item overflows and before disposal tells
the reasons apart. A scheduler sees only items that have not expired at the instant of its decision. Snapshots read no
clock, so they count expired items until something removes them.

A time source that fails during a call fails that call. If it fails for a waiting consumer, only that one is rejected,
because nobody can tell whether the item has expired. On a timer there is no call to tell, so an event reports it. The
items stay, but each handoff still checks them.

## Backpressure (54)

Support cancellable waits for readiness. Another producer may consume the space before a notified producer
resumes. Allow producers to pause at a high watermark and resume at a low watermark. Enforce hard limits
independently. Express capacity and watermarks in item count, aggregate weight or both. Items weigh one by
default. Reject an item immediately if its weight can never fit.

`whenReady` waits until there is space for an item of the given weight, without an eviction, and intake is not paused. It tells
every caller whose item would fit at the same time. Its callers hold no item, so they take no place among the waiting
producers, who come first, and the limit on those does not apply. A rendezvous queue is ready while a consumer waits.

Each measure has its own pair of marks, `watermarks: { count: { high, low } }`, so that a high mark without a low one
cannot be written. Marks combine like this: intake pauses when either level reaches its high mark and resumes once
both are down to their low ones. A high mark can equal the capacity but not exceed it, because it could never be reached. Every item
weighs at least one, so a weight limit also bounds the count, and a count limit bounds the weight of unweighed items.

The queue judges both as the last step of a delivery. Space that a waiting producer takes at once, an eviction or an
item that goes straight to a consumer is therefore no reason to resume or to pause. Snapshots go by the current
levels, so that code that runs during a delivery can stop in time. Closing the queue ends the waits and the reports, and so does a scheduler that fails for good.

## Gates and concurrency limiting (55–56)

Successful admission transfers a permit to the caller. Policies manage the permit through quiescence of the
protected downstream work, including abandoned attempts. A limiter outside retry holds capacity across backoff.
A limiter inside retry acquires separately for each invocation. [Select work before acquiring semaphore capacity](adr/0032-select-admissions-before-semaphore-acquisition.md).

Give admission rejection a structured reason and neutral dependency health impact. Suppress automatic retry
by default and allow explicit retry decisions and fallback.

Map a gate rejection to the existing rejected outcome using `AdmissionRejectionError`, a `RejectionError`
subclass carrying the reason. Start no attempt for that refusal. Immediately register permit release with
`context.defer()` before invoking the continuation. Check that a subsequent invocation can encounter capacity
still held during earlier cleanup.

Policies own gates they construct. Disposing a policy leaves any borrowed gate under its caller's ownership
and available to other policies. Support fixed request
attributes and synchronous selectors. Evaluate selectors once per invocation and retain the results through
waiting and execution.

Document how to track deferred work explicitly. For example, a gateway that returns a stream must keep the
permit until generation finishes. Returning a stream alone gives the policy no way to observe that lifetime.
Defer automatic stream wrapping and protocol-specific detection to later integrations.

`tryAcquire()` returns an immediate permit or typed rejection. `acquire()` can wait and returns the same result
shape. Preserve existing interruption behavior. Report the affected limit or partition where applicable.
Apply the same ordering and eligibility rules to immediate requests so polling cannot bypass waiters.

Resolve simultaneous conditions in order. A committed decision stands.

1. Validate request arguments.
2. Check for existing interruption.
3. Check for closure or draining.
4. Reject permanently impossible weights.
5. Apply shedding and admission rules.
6. Enforce waiting limits if the request would wait.

| Reason            | Meaning                                                 |
| ----------------- | ------------------------------------------------------- |
| `capacity`        | Execution capacity is unavailable immediately.          |
| `queue-full`      | Waiting capacity is exhausted.                          |
| `weight-exceeded` | The request can never fit.                              |
| `key-limit`       | A required new key would exceed the active-key limit.   |
| `wait-expired`    | The gate's own wait limit elapsed.                      |
| `shed`            | A shedding rule refused the request.                    |
| `evicted`         | Another request displaced this waiter.                  |
| `draining`        | The gate has stopped accepting requests during a drain. |
| `closed`          | Admission has permanently ended.                        |

A gate waits by default without a limit, [like every limit](adr/0035-wait-by-default-when-a-limit-is-full.md), and
`maxWaiting: { count, weight }` bounds that. `queue-full` names the limit that left no room. A gate whose limit is zero has
no line, so it refuses for `capacity`, as `tryAcquire()` does. A `maxWait` of zero always reports `wait-expired`, so that
a caller who passes what is left of a budget handles one reason.

A decision is committed when the promise fulfills. Until then an interruption, `maxWait` or closure takes reserved
capacity back. A request leaves the line once its capacity is reserved, so it counts as active and no longer towards `maxWaiting`.
Following the sources of a wait can run code that uses the gate, so a request looks again just before it joins the line.
An overdue request keeps its place until its timer fires or its turn comes, as in a semaphore.

Closing refuses waiting requests. Finishing the backlog first is up to draining. Snapshots read no clock, so they leave
out the oldest wait until load shedding needs the arrival times.

Offer strict FIFO, work-conserving selection and bounded bypass. Default ordinary limiters to strict FIFO and
fair scheduling to bounded bypass. Limit younger requests taking capacity needed by an older request.
Protect only the bottleneck. A request blocked independently by its tenant limit cannot reserve global capacity.
Bound bypass by count, elapsed time or both. Protect the request at the first bound reached. Default fair
scheduling to a finite count.

## Bulkheads (57)

Within one bulkhead, admit atomically across the global limit and all applicable partition dimensions.
For example, one request can count against provider, tenant, model and tenant–model limits together.
Skip temporarily blocked partitions while preserving scheduling order among eligible requests. Defer general
atomic acquisition across unrelated synchronization primitives.

Require an explicit active-key limit for dynamic partitions. Reclaim idle partitions promptly. Reject a request requiring
a new key when the limit is exhausted. Never evict a partition with waiters, pending grants or outstanding ownership.
Enforce global and per-partition waiting limits on both count and aggregate weight. Every applicable limit must fit.

Use native `Map` equality for arbitrary keys, including object identity. Selectors can normalize keys.
Identical values in separate dimensions refer to distinct limits. Validate all dimensions and
[reserve together](adr/0033-reserve-bulkhead-capacity-atomically.md). Roll back every pending reservation on interruption.

Configure concurrency, waiting limits and active-key bounds per dimension. Allow explicit resizing of aggregate
and dimension-wide concurrency within immutable maxima. Preserve ownership after a decrease and withhold new
grants until they fit. Reject weights above an applicable maximum. Leave individual key overrides to Phase 10
and adaptive resizing to Phase 13.

## Load shedding (58)

Allow priority thresholds to reject work before saturation. Hard limits apply at every priority. Expose execution
utilization, waiting count and weight utilization and the oldest eligible wait duration. Support synchronous
custom decisions over immutable local state and separate activation and recovery thresholds. Keep these distinct
from producer watermarks. Defer rolling latency statistics and health signals.

Optionally let higher-priority arrivals displace waiting requests. Return `evicted` to displaced callers.
Existing owners keep their permits.

## Drain controller (59)

Stop accepting requests. By default finish the accepted backlog, with an option to reject it immediately.
Report drained only after resolving the backlog, ending ownership and reaching quiescence. Allow resumption
during or after a drain. Permanent closure prevents resumption.

Track dynamic participation with owned registration handles. Release completes participation. Coordinate closing
registration and observing zero participants atomically. This requires no recurring synchronized generations.
Keep the fixed barrier unchanged and defer a separate phaser until a workload needs generation membership changes.

Give each drain cycle a distinct identity. Resuming before completion settles that cycle with a resumed result.
Unreleased participants count toward subsequent cycles. Earlier callers never wait for a later cycle.

## Graceful shutdown (60)

Stop intake, drain, request cancellation of remaining work, dispose resources when safe and report the result.
Configure the grace period and cancellation wait independently. Run explicitly ordered stages with concurrency
within a stage. Collect component failures and continue independent cleanup while preserving dependency safety.

Share one shutdown lifecycle across callers. Each caller may interrupt its own wait independently. When the
shutdown budget expires, return an incomplete report identifying failures and outstanding work. Keep tracking
ownership and protect resources still in use. Applications own host signals, lifecycle hooks and process termination.

Return immutable report snapshots. Expose eventual quiescence and late cleanup failures separately.
Support explicit shutdown with a detailed report and asynchronous disposal through `Symbol.asyncDispose` where
applicable. Offer synchronous disposal only where initiating closure without awaiting it is safe.

`Shutdown` takes ordered stages of named components. A component has a `stop` function, which refuses new work,
finishes what is left and releases what the component owns, and can have a `cancel` function. One function covers
intake, draining and disposal, because each component does them in that order and only the order between components
needs coordination. To refuse work everywhere at once, put the components in one stage.

A component has finished once its calls have settled, also if they failed, so the next stage still begins.
Both budgets cover all stages together, because the host limits the time of the whole process. The second starts when
cancellation is requested, so a late timer does not use it up. Components that are asked to stop after the grace
period are asked to cancel at once.

Every caller of `run` receives the same report. `quiescence` has the final one, which includes the failures that came
after an incomplete report. Those also arrive as events. Disposal throws the report unless everything stopped in
time and without failing, because nobody else would see it.

## Diagnostics

Expose cheap snapshots of buffered count and weight, waiting producers and consumers, active and waiting
admission counts and weights, available capacity, active partitions, oldest wait, drain state and shutdown state.
Avoid per-request diagnostic allocation unless requested.

Offer opt-in events for queue transitions, admission decisions, expiration, shedding, draining and shutdown.
Follow execution lifecycle conventions for policy events. Leave aggregation, exporters and history to Phase 11.
Isolate observer failures from admission, ownership, ordering and cleanup.

## Delivery order

Before implementation, review representative TypeScript examples for inference, discoverability and configuration
burden. Cover simple use and advanced compositions for each capability before fixing its public contract.
Make each increment independently usable and testable, with applicable models, examples and documentation.

| Increment | Tasks            | Scope                                                       |
| --------- | ---------------- | ----------------------------------------------------------- |
| A         | 49–50            | Queue ownership, cancellation, bounds and overflow          |
| B         | 51–52            | Priority, aging and fairness                                |
| C         | 53–54            | Expiration and backpressure                                 |
| D         | 55–56            | Admission gates and concurrency policies                    |
| E         | 57–58            | Partitioned bulkheads and shedding                          |
| F         | 59–60            | Draining and graceful shutdown                              |
| G         | Across all tasks | Compatibility, stress, performance and release verification |

## Verification

Check bounded [TLA+ models](adr/0028-model-synchronization-protocols-in-tla.md) before implementing new concurrent
protocols. Cover the behavior with deterministic tests, stress workloads, compatibility checks and performance measurements.

Run reproducible stress workloads. Check capacity conservation, eventual progress under each strategy's
documented assumptions and memory retention after quiescence.

| Workload                                   | What to check                                                               |
| ------------------------------------------ | --------------------------------------------------------------------------- |
| Sustained overload                         | Retained work stays within configured execution, buffer and waiter bounds.  |
| Cancellation storms during handoff         | Each item has exactly one owner or a recorded discard.                      |
| Heavy requests competing with lighter work | Bypass stops at the configured bound.                                       |
| Noisy neighbors                            | A saturated tenant allows eligible peers to use available capacity.         |
| High-cardinality partition churn           | Idle keys are reclaimed and live keys survive.                              |
| Multi-dimensional admission                | Interruption leaves no partial reservation.                                 |
| Expiration during selection                | Expired work never reaches a consumer.                                      |
| Shutdown with uncooperative work           | The report identifies outstanding work and its resources remain protected.  |
| Shared gates across retries and timeouts   | Ownership follows protected work through cleanup across policy invocations. |
