# Separate scheduling decisions from execution

Retries and polling can share a schedule even when they handle execution and cancellation differently. Each traversal gets its own driver so concurrent operations can reuse one immutable definition without advancing each other's backoff. The caller owns waiting and execution, which lets tests inspect decisions without running timers.
