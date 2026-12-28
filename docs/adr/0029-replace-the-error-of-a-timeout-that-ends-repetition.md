# Replace the error of a timeout that ends a retry or poll

A deadline that ends a retry or poll used to discard the last outcome, which usually says why the work never succeeded. The caller now receives a `RepetitionTimeoutError`, a subclass of `DeadlineExceededError` that carries it. `execute` rejects with the error alone, so only the error reaches every caller. The subclass lives in the execution package because cancellation does not know what an outcome is.

This gives up a guarantee: the error of such a timeout is no longer the `signal.reason` of its scope. It still is when no call had completed, or when no retry or poll was running. Cancellation always keeps its original reason.

The outermost retry or poll with a completed outcome supplies it, because its outcome is what the caller asked to repeat. The kernel records outcomes as they arrive, since a deadline can settle an operation before its policies answer. Each operation reports only its own.

## Considered options

- **A field on the timeout outcome** keeps the identity of the error, but is lost through `execute`. It could not be typed either, because policies outside the retry or poll can change the result type.
- **A callback** still makes every caller carry the outcome out of the operation.
- **Adding the outcome to the existing error** would show one operation's data to others, because every scope that a deadline reaches shares its reason.
