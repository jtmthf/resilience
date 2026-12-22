# Enforce repetition safety at physical invocation

Two policies can independently see no outstanding work and both decide to invoke it. The kernel therefore checks eligibility and reserves the attempt atomically before calling the work, including for custom policies, with no unrestricted bypass. A timed-out attempt can still overlap a retry, so the check uses actual outstanding work regardless of the label a policy gives the next attempt.
