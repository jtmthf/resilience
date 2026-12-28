# Exclusive borrowing

Run `mise exec java http:tla2tools -- bash models/check.sh models/pool/*.cfg`.
TLC checked 18 distinct states for two one-shot borrowers and one slot before implementation.
The model assumes successful lifecycle work, eventual return and weak fairness of the
enabled step. With finite demand these imply both borrowers finish and no work remains
(`Drained`). It excludes cancellation, shutdown, failed destruction and queue order.

The [portable tests](../../packages/sync/tests/resource-pool.portable.test.ts) exercise these properties.

- `Accounting` counts the slot from Start through Ready and Lend, including destruction
  until Finish. A controlled factory and destroy callback block the next borrow. Idle
  resources are reused before creation, so an idle slot needs no semaphore permit.
- `Exclusive` allows one owner. Return clears ownership exactly once, either recycling
  the resource or starting destruction. The next borrower progresses after return.
- `Pool.early.cfg` breaks Return. TLC finds Start, Ready, Lend to 1, Early, Lend to 2.
  Both callers now own the slot. The callback regression awaits release and disposal
  before settling and checks that the second callback stays out.
