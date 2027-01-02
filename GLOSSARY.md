# Resilience

Developers can use resilience primitives directly or combine them into policies of their own.

## Language

**Primitive**:
A standalone resilience capability with its own public contract. A developer can use it without adopting a **Policy**.

**Policy**:
A rule that governs the execution of an operation. A **Policy** can combine **Primitives** to enforce that rule.

## Execution

**Logical operation**:
One caller intent with one identity and one caller-visible **Outcome**. It can involve zero or more **Physical attempts**.

**Operation name**:
A stable name shared by **Logical operations** that perform the same kind of work.

**Dependency identity**:
An identifier for the service or resource an operation relies on. Different kinds of work can share a dependency.

**Child operation**:
A distinct **Logical operation** attached to a parent **Logical operation** and subject to its **Cancellation** and **Deadline**.

**Physical attempt**:
One committed effort to run the underlying work for a **Logical operation**, with its own identity, timing and **Outcome**. It starts immediately before the work is invoked, so **Cancellation** at that moment can end it without the work running. Attempts can overlap.

**Abandoned attempt**:
A **Physical attempt** whose requester stopped waiting before receiving its **Outcome**. It can still be **Outstanding work** or have already finished.

**Attempt number**:
The position of a **Physical attempt** in start order within its **Logical operation**, starting at one.

**Attempt type**:
The reason for invoking a **Physical attempt**, such as an initial invocation, a retry after an unsuccessful outcome or a speculative hedge alongside outstanding work.

**Outcome**:
The terminal result observed for a **Logical operation** or a **Physical attempt**. A successful execution can carry a business refusal, such as a declined payment.

**Completion certainty**:
What is known about whether the intended effect of an operation occurred. A caller can know its **Outcome** while the effect remains uncertain.

**Outcome classifier**:
A rule that interprets an **Outcome** in its **Execution context** without changing the original result.

**Retryability**:
Whether another invocation might help. Permission to repeat the work also depends on **Operation semantics** and **Completion certainty**.

**Health impact**:
How an **Outcome** contributes to assessing a dependency's health. A neutral observation is deliberately excluded, while an unknown one has unclear significance.

**Failure category**:
A description of the problem identified by an **Outcome classifier**, including problems conveyed by a successful response.

**Execution context**:
The information and capabilities supplied to work as it runs.

**Attempt context**:
The **Execution context** of a particular **Physical attempt**.

**Execution scope**:
The lifetime that groups **Child operations**, in-flight work and owned resources under a **Cancellation scope**.

**Execution handle**:
The caller's means of identifying and cancelling one **Logical operation** and observing its **Settlement** and **Quiescence** separately.

**Settlement**:
The point when a **Logical operation** has a final caller-visible **Outcome**.

**Outstanding work**:
Work that an **Execution scope** still tracks because it has yet to finish, even if **Cancellation** has been requested.

**Quiescence**:
The point when all tracked work has finished and all owned resources have been released. It can occur after **Settlement**.

**Pipeline**:
An ordered nesting of **Policies** around work. An empty pipeline executes the work directly.

**Continuation**:
The remaining work downstream of a **Policy**. The policy can invoke it zero or more times during its own invocation.

**Policy invocation**:
One entry into a **Policy** during a **Logical operation**. It has its own identity even if it produces no **Physical attempt**.

**Operation storage**:
Mutable state that **Policy invocations** share within one **Logical operation**. It is separate from the state a **Policy** keeps across operations.

**Synthetic outcome**:
An **Outcome** supplied by a **Policy** in place of a downstream result, such as a cached value or a fallback.

**Lifecycle event**:
An immutable record of an occurrence during execution, ordered within its **Logical operation**.

**Lifecycle observer**:
A recipient of execution events with no authority to control execution.

**Late settlement**:
The settlement of a **Physical attempt** after its **Logical operation** has already reached **Settlement**.

**Operation semantics**:
The guarantees a developer declares about the effects of repeating a **Logical operation**.

**Read-only operation**:
An operation that makes no externally observable change.

**Idempotent operation**:
An operation whose repetition has the same intended effect as a single execution.

**Keyed-idempotent operation**:
An operation whose repetition has the same intended effect as a single execution when the same idempotency key is used.

**Non-idempotent operation**:
An operation whose repetition may produce additional effects.

**Idempotency key**:
An application-owned identifier shared by invocations that should have the same intended effect, potentially across separate **Logical operations**.

**Concurrency safety**:
The guarantee that overlapping **Physical attempts** are safe for the same intent. Sequential idempotence alone does not establish this guarantee.

**Repetition eligibility**:
Whether another **Physical attempt** is safe given the **Operation semantics**, evidence about prior effects and any **Outstanding work**.

## Execution policies

**Timeout policy**:
A **Policy** that gives downstream work a fresh time budget on each **Policy invocation**, subject to any earlier **Deadline**.

**Deadline policy**:
A **Policy** that limits downstream work to a fixed **Deadline** or a budget measured from the start of the **Logical operation**. Re-entering the policy cannot renew that budget.

**Retry**:
Another invocation of a **Continuation** because classification or a policy predicate indicates that another try might help. The outcome can be a successful response that conveys a failure.

**Retry exhaustion**:
The point at which another **Retry** would otherwise proceed but the invocation limit or **Schedule** permits no more calls.

**Retry suppression**:
The decision to withhold a **Retry** because **Repetition eligibility** rules make another attempt unsafe.

**Repeat**:
Another invocation of a **Continuation** after a successful result, subject to a count, predicate or **Schedule**.

**Polling**:
Repeated observation until a result satisfies a desired condition or a stopping limit is reached.

**Observation**:
One call that **Polling** makes to its **Continuation**. It can involve several **Physical attempts**, such as those of a nested **Retry**.

**Fallback**:
A **Synthetic outcome** supplied in response to a downstream **Outcome**.

**Conditional policy**:
A **Policy** that selects a branch from the **Execution context** each time it is invoked. A branch can apply a **Pipeline** or pass through to the **Continuation** unchanged.

## Time and cancellation

**Duration**:
A finite, non-negative amount of elapsed time. A day is always 24 hours and a week is always seven days.

**Wall-clock instant**:
A point on the external timeline. A clock correction can change which instant a clock reports as the present.

**Monotonic instant**:
A point on one clock's nondecreasing timeline. Only points on the same timeline can be compared or used to measure a **Duration**.

**Deadline**:
The limit on an operation's time budget, either a **Monotonic instant** or no limit. A child inherits the earlier limit, and expiry alone does not request **Cancellation**.

**Cancellation**:
An irreversible request for work to stop. The first reason stands even if work continues or another request follows.

**Cancellation source**:
The origin of the winning **Cancellation** request. Descendants inherit that origin along with the reason.

**Cancellation scope**:
The lifetime within which work shares a **Cancellation** request and an effective **Deadline**. Cancellation flows from a parent to its descendants, and attached children cannot outlive their parent.

**Interruption**:
The end of a wait because its abort signal or **Cancellation scope** was cancelled or its **Deadline** expired. The work being waited for can continue.

## Synchronization and resource ownership

**Waiter**:
A pending request for a resource or a change in state. An **Interruption** ends that request even if the work it awaits continues.

**Asynchronous signal**:
A remembered indication of readiness. A manual reset signal stays set until cleared. An automatic reset signal retains at most one unconsumed indication.

**Condition**:
A source of notifications that shared state may have changed. Only current **Waiters** can receive a notification.

**Countdown latch**:
A gate that opens permanently once a fixed number of completions have been reported. An **Interruption** of a **Waiter** does not count as a report.

**Weight**:
The number of units of capacity requested together in one **Acquisition** and returned together on release. For a queued item, the number of units it counts towards the **Queue capacity**.

**Grant**:
Capacity reserved for a **Waiter** until it takes **Ownership**. An **Interruption** during this interval returns the capacity.

**Acquisition**:
The process of obtaining a **Permit**. A successful acquisition transfers **Ownership** even if the new owner has yet to resume work.

**Ownership**:
The exclusive responsibility to release a resource or share of capacity. **Cancellation** alone leaves that responsibility with the owner.

**Permit**:
The right to use a share of capacity and the accompanying **Ownership** of that share until release.

**Barrier generation**:
One round of coordination at a reusable barrier. Participants succeed together when the required number arrive, or the generation breaks and its participants fail together.

**Task group**:
A lifetime that owns a set of **Child tasks** and tracks them through **Quiescence**.

**Child task**:
Work owned by a **Task group**. It can be a standalone activity or a tracked **Logical operation**.

**Join**:
Closing a **Task group** to new children and waiting for **Quiescence**. An **Interruption** can end an individual wait while the group continues tracking its children.

**Collateral cancellation**:
The rejection of a **Child task** that only passes on the **Cancellation** of its **Task group**. It is not an independent failure.

**Resource pool**:
An owner of reusable resources that lends each resource to at most one borrower at a time. The pool remains responsible for eventual destruction.

**Lease**:
The exclusive right to use one resource from a **Resource pool** and the responsibility to return it. The borrower owns the lease and the pool owns the resource.

**Resource validation**:
A check that a recycled resource is still healthy before its **Resource pool** lends it. A resource that comes straight from its factory is trusted.

**Lease invalidation**:
An irreversible decision to retire the borrowed resource when its **Lease** ends. The borrower retains access until release.

**Quarantined slot**:
A unit of **Resource pool** capacity withheld because destruction failed and the resource might still exist. Confirmation of its independent destruction or pool closure ends its quarantine.

**Singleflight**:
Coordination that lets callers share one outstanding execution per key. Each **Waiter** can leave independently.

**Flight**:
One shared execution for a key under **Singleflight**. It remains outstanding until the work finishes, even if every **Waiter** has left.

## Queues and admission control

**Concurrency limiter**:
A **Primitive** that bounds simultaneous work across calls. Calls wait for capacity by default.

**Task pool**:
A reusable **Primitive** that schedules independent submissions, runs accepted work under shared limits and delivers each result to its submitter. It can own pending submissions before any **Logical operation** starts.

**Idle**:
The state of a **Concurrency limiter** or **Task pool** with no pending or active work. Tracked **Logical operations** remain active until **Quiescence**. An idle scheduler can still accept work unless closed or **Draining**.

**Bounded concurrent mapping**:
Processing a collection under a concurrency limit and a separate bound on **Outstanding inputs**.

**Outstanding input**:
One source read in **Bounded concurrent mapping**, from the request for an item until its result is consumed or it leaves processing without a result. A read still in progress counts, as does a completed result waiting for its turn.

**Admission request**:
A request for permission to execute work. It can receive **Admission** or an **Admission rejection** immediately, or remain eligible while waiting until a decision or an **Interruption** ends the wait.

**Admission**:
Permission to proceed with the requested **Weight** secured under every applicable limit.

**Admission rejection**:
A decision that ends an **Admission request** without permission to execute. An **Interruption** is a separate way for a wait to end.

**Admission gate**:
A **Primitive** that decides whether to admit an **Admission request**, keep it waiting or reject it.

**Bulkhead**:
A limit on concurrent work and waiting work that isolates one group of requests from others.

**Partition**:
A group of requests that share a **Bulkhead**'s limits for one application-defined key.

**Fairness**:
How competing eligible requests share opportunities to use capacity over time.

**Queue order**:
The rule for which buffered item leaves next: arrival, priority, a comparator or a **Queue scheduler**, either among all items or within each **Fair group**. Items that rank the same leave in arrival order. It does not affect the order in which producers and consumers wait.

**Fair group**:
Buffered items that share one application-defined key. The groups that have items take turns to deliver them.

**Share**:
The **Weight** that each turn of a **Fair group** is worth. It sets how much the group delivers in proportion to others.

**Credit**:
The **Weight** that a **Fair group** can still deliver in its turn, or has saved for later ones. A group without items has none.

**Queue scheduler**:
Application code that decides which buffered item goes to a waiting consumer, if any. It can hold every item back until the queue changes or until a **Wake-up**.

**Wake-up**:
The future instant at which a queue looks at its items again, because a **Queue scheduler** asked to decide then or an item expires.

**Priority aging**:
An increase in the effective priority of a request or buffered item as it waits.

**Overflow strategy**:
The rule for handling an incoming item that would have to wait for space in the queue.

**Eviction**:
The **Discard** of buffered items to make space for an incoming one. Both happen at the same moment.

**Handoff**:
The transfer of **Ownership** of an item to a consumer, directly from a producer or from a queue.

**Discard**:
The end of a queue's **Ownership** of an item without a **Handoff**, also if the queue took the item only to discard it. The application receives the item once and can recover it. After a rejection, the producer keeps the item instead.

**Item expiration**:
The point when an item ceases to be eligible for **Handoff** because its time has run out. The queue then **Discards** it, at the latest when somebody needs its space or would receive it. An item that expires before the queue could accept it is discarded instead of accepted.

**Item lifetime**:
How long an item may stay in the queue, measured from when the queue accepts it. Waiting for space does not count. An absolute deadline can end it sooner.

**Maximum wait**:
The longest that one caller is willing to wait, measured from its call. It ends the wait with a reason of its own, unlike an **Interruption**, and says nothing about the lifetime of an item.

**Queue capacity**:
The most items a queue owns at once, by count, total **Weight** or both. Items that producers still wait to enqueue are not part of it. A queue with a capacity of zero owns nothing.

**Rendezvous**:
A **Handoff** directly from a producer to a consumer, for which either waits. Both succeed at the same moment.

**Backpressure**:
Feedback that slows or pauses intake as a queue fills or **Outstanding inputs** reach their bound. Readiness to resume carries no reservation of capacity.

**Readiness**:
The state of a queue that has space for a value of a given **Weight** now, without an **Eviction**, and has not paused intake. A queue without a buffer has space while a consumer waits. It is advice that can be outdated by the time a producer acts on it.

**Watermark**:
A level of count or **Weight** at which a queue asks producers to pause or to resume. Intake pauses at a high one and resumes only once the queue is down to the low one. It refuses nothing, unlike the **Queue capacity**.

**Active key**:
A partition key with waiting requests, pending **Grants** or capacity under **Ownership**.

**Bounded bypass**:
An ordering rule that limits how many younger requests may take capacity needed by an older waiting request.

**Load shedding**:
Deliberate **Admission rejection** to protect a service under load, even when some capacity remains.

**Draining**:
A period in which new requests are refused while existing work reaches **Quiescence** and waiting requests are served or rejected.

**Drain cycle**:
One instance of **Draining** with its own completion result. Resuming admission ends that cycle even if some participants remain active.

**Registration**:
Proof that one participant counts towards **Draining**. Releasing it ends the participation. A participant that is still registered when a **Drain cycle** is resumed counts towards the next one.

**Graceful shutdown**:
Permanent retirement of a set of components through coordinated **Draining**, **Cancellation** when needed and safe resource disposal.

**Shutdown stage**:
Components that a **Graceful shutdown** stops at the same time. A later stage holds what earlier ones use, so it begins only once those have finished.

## Scheduling

**Schedule**:
A reusable rule that takes an input and determines whether a **Recurrence** is permitted and, if so, how long to wait.

**Recurrence**:
An additional occurrence permitted by a **Schedule**. The initial operation consumes no recurrences.

**Schedule driver**:
The independent state of one traversal of a **Schedule**. Concurrent traversals can advance without affecting each other.

**Random source**:
A supplier of uniform samples from zero up to but excluding one. A test can substitute a reproducible source for the production one.

**Backoff**:
A rule for spacing successive **Recurrences** by a fixed or changing delay.

**Jitter**:
Random variation in a delay that helps spread **Recurrences** across time.

**Decorrelated jitter**:
A form of **Jitter** in which the previous sampled delay determines the upper sampling bound for the next **Recurrence**.

**Schedule intersection**:
A **Schedule** that permits a **Recurrence** only when both constituent schedules permit it. The longer of their two delays applies.
