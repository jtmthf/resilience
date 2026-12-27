# Preserve ownership after cancellation

A request can time out while its database transaction continues. Revoking its permit at [settlement](0008-separate-operation-outcome-from-attempt-settlement.md) could admit a second transaction into the same critical section.

An interrupted acquisition returns any pending grant. Once ownership transfers, only release or disposal returns capacity, even if the owner ignores cancellation indefinitely.

For asynchronous acquisition, check for interruption one last time and transfer ownership when the acquisition promise fulfills. The caller might resume several microtasks later. Returning capacity in that gap would let the caller receive a permit that someone else already holds.
