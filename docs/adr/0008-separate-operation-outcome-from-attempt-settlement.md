# Separate the caller's outcome from attempt settlement

Work can ignore cancellation indefinitely, so waiting for every attempt to settle would let that work defeat an enforced deadline. The logical operation can report a timeout while the kernel continues tracking outstanding attempts and managing their resources. Late settlement cannot change the caller's outcome, and completion certainty remains separate from the outcome kind because several kinds can leave the effects unknown.

A policy invocation follows the same rule. If its call is interrupted, `policy.exited` records what the policy did, while its caller receives the interruption. A trace can therefore show a policy succeeding inside a call that timed out. A policy that only passes on the reason for its own interruption exits with that timeout or cancellation instead of a failure.
