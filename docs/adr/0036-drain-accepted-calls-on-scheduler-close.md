# Drain accepted calls on scheduler close

Not implemented yet.

Once a concurrency limiter or task queue accepts a call, the submitter can rely on it running unless explicitly cancelled. Closing permanently refuses new calls and lets the backlog finish, so closing the underlying semaphore immediately would interrupt callers too soon.

Waiting for idle leaves admission unchanged. Cancelling pending calls settles them without starting them, while cancelling running work only requests that it stop. As with [task groups](0025-join-task-groups-through-quiescence.md), a tracked execution holds capacity through quiescence even when the caller already has an outcome. For an ordinary callback the scheduler can observe only the completion it returns.
