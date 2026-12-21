# Resilience

Developers can use resilience primitives directly or combine them into policies of their own.

## Language

**Primitive**:
A standalone resilience capability with its own public contract. A developer can use it without adopting a **Policy**.

**Policy**:
A rule that governs the execution of an operation. A **Policy** can combine **Primitives** to enforce that rule.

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

**Cancellation scope**:
The lifetime within which work shares a **Cancellation** request and an effective **Deadline**. Cancellation flows from a parent to its descendants, and attached children cannot outlive their parent.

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
