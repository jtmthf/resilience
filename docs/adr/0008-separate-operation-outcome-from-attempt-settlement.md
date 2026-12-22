# Separate the caller's outcome from attempt settlement

Work can ignore cancellation indefinitely, so waiting for every attempt to settle would let that work defeat an enforced deadline. The logical operation can report a timeout while the kernel continues tracking outstanding attempts and managing their resources. Late settlement cannot change the caller's outcome, and completion certainty remains separate from the outcome kind because several kinds can leave the effects unknown.
