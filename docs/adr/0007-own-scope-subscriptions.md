# Own scope subscriptions instead of composing with `AbortSignal.any()`

`AbortSignal.any()` cannot unsubscribe, so a long-lived signal or parent scope collects an entry for every finished scope until garbage collection. Parents therefore track attached children explicitly, and scopes and sleeps share one `any([input])` subscription per external signal within each package, attaching and detaching as they start and finish. `any()` remains in that one place because a direct listener misses cancellation when another listener stops propagation.

## Consequences

The first reason still wins across the tree, reading `scope.signal` is always current, and descendants abort before listeners on an ancestor scope's signal run. User code cannot mark several native signals before notifying listeners, so a previously saved scope signal can lag inside listeners on another branch or on the external signal. It catches up before the cancelling call returns.

## Considered Options

Composing scopes with `any()` marks a whole tree at once. We did this first and dropped it, because it leaves cleanup to garbage collection and registers each scope with every ancestor. Direct listeners release fully but can be swallowed.
