# Enforce repetition safety at physical invocation

Two policies can independently see no outstanding work and both decide to invoke it. The kernel therefore checks eligibility and reserves the attempt atomically before calling the work, including for custom policies, with no unrestricted bypass. A timed-out attempt can still overlap a retry, so the check uses actual outstanding work regardless of the label a policy gives the next attempt.

A policy's wait for outstanding attempts covers the same logical operation as the check, rather than only attempts started beneath that policy. A policy refused because of an earlier invocation's timed-out attempt can then wait for that attempt instead of submitting again.
