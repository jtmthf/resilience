# Retry without waiting for earlier attempts

Agreed on 2027-01-01. `@resiliencejs/policies/next` implements it except for hedges. [The spec](https://github.com/jtmthf/resilience/issues/296) covers the whole API. It will replace the [requirement for explicit semantics](0014-require-semantics-for-repetition-policies.md) where the two conflict.

Wrapping work in `retry` is permission to repeat it. When an attempt times out, its signal is aborted and the next one starts after the usual delay, even if the earlier one ignores its signal and is still running. Three attempts of five seconds then end on time, as the code says.

The first attempt to succeed wins, including one that timed out and finished late. Before the next attempt starts, timers get one more turn, so that a success at the same moment is used instead.

A late success passes through a step of the application's own that only passed the timeout on, although the step has already returned and cannot check the value. Ignoring it would lose the late success behind every step that logs or measures. Checks belong in the work, which fails by throwing.

An attempt that timed out keeps that error if it later fails in another way. Work that stops when asked often fails with an `AbortError`, which would tell `shouldRetry` and the caller less than the timeout.

Two options ask for stricter behaviour. `retry({ overlap: false })` waits for the earlier attempt to stop, and only an outer timeout then bounds a hung one. It waits for the last attempt too, whose late success would otherwise be reported as a timeout. `stripe.run(chargeCard, { retry: false })` runs the work once, even though the shared policy retries or hedges.

`retries` is a limit on extra calls, whatever starts them. Retry passes its allowance to the pieces inside it, and a hedge takes from it before starting a copy. `policy(retry({ retries: 3 }), hedge())` therefore makes at most four calls. A hedge only answers slowness and leaves a quick failure to retry, which waits before trying again. A step of the application's own takes from it with `takeRetry()`.

## Considered options

- **Waiting for the earlier attempt to finish by default.** We agreed on this first. A call that hangs and ignores its signal would then block forever, despite its time limit.
- **Requiring callers to declare semantics.** This is the first obstacle for someone who only wants to retry a call, and adds little where they have just asked for a retry.
- **Forbidding overlap by giving up.** Readers expected `overlap: false` to wait, so that is what it does.
- **Separate pieces in the list**, such as `neverRepeat()` and `noOverlap()`. Readers could not tell what they did.
- **A separate piece that caps calls.** It adds a name to learn, and `retries` would still be exceeded without it.
- **A concurrency limit of one.** It also makes unrelated callers wait for each other.

## Consequences

By default, two calls can run at the same time when the work ignores its signal. Capacity freed by an abandoned attempt must not be reused before retry learns how the attempt ended, or a second attempt could start just as the first succeeds.

The allowance only reaches pieces inside retry. A hedge around a retry starts a second copy of the whole thing, with its own retries, and a retry inside a retry multiplies.
