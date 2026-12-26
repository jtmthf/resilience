# Start an attempt when it is announced

Observers receive `attempt.started` immediately before the work is invoked, so an observer can cancel the attempt before its work runs. The attempt still counts: it keeps its number and settles as cancelled or timed out, with completion `not-completed` and neutral health impact. The kernel supplies that classification itself, because an application's rule for interrupted work would wrongly suggest a possible effect.

We considered counting only invoked work, which matches dependency traffic exactly. Observers would then see starts that never settle, and reusing the number would give two attempts the same one. Instead, every start has exactly one settlement, and an operation can report an attempt that never reached the dependency.

The same reasoning covers a logical operation that times out or is cancelled before any work is invoked. The kernel supplies that classification too, so an application cannot give the outcome a category of its own. Classifiers still see refusals, fallbacks and cached values, because those are answers from a policy rather than interruptions.
