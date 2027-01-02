# Separate submission from execution

Not implemented yet.

A task pool owns jobs before they start and across repeated waits until it is idle, while a [policy](0039-build-policies-as-one-ordered-list.md) owns one call at a time. The pool therefore runs ordinary functions and has no retries or time limits of its own. A job gets those from the policy it is wrapped in, and holds its place until the work has really stopped.

A pool and a policy can share one concurrency limit, so callers can coordinate capacity across workloads. Keep bounded mapping usable without a pool, because a mapper that controls its source can pause intake directly.
