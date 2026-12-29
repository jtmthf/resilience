# Exclusive borrowing

Run `mise exec java http:tla2tools -- bash models/check.sh models/pool/*.cfg`.
TLC checked 18 distinct states before implementation for two one-shot borrowers
and one slot. Combining factory completion and lending in the same turn leaves
17 distinct states. `TypeOK` checks the phase, caller sets and occupied count.
With finite demand, successful lifecycle work, eventual return and weak fairness,
both borrowers finish and no work remains (`Drained`). This model excludes
cancellation, shutdown, failed destruction and queue order.

The [portable tests](../../packages/sync/tests/resource-pool.portable.test.ts)
exercise the [pool transitions](../../packages/sync/src/resource-pool.ts).

- Start reserves a semaphore permit in `#borrow` before calling the factory.
  Lend issues the lease after creation or by popping an idle loan. The model
  abstracts away which borrower started creation. The lazy creation test checks
  that the next borrower gets the same resource.
- Return clears the lease in `#finish`. The pool either stores the loan and releases
  the permit or starts destruction. Finish releases the permit after destruction.
  `Accounting` counts a slot across all these phases. Idle resources need no held
  permit because borrowing always checks idle storage before starting creation.
- `Pool.free.cfg` frees capacity on Return before Finish, violating `Accounting`.
  The slow lifecycle test blocks creation and destruction and checks that another
  factory call waits. `Pool.strand.cfg` disables lending from idle storage, violating
  `Drained`. The same test suite awaits a second borrower after healthy return.
- `Pool.early.cfg` breaks `Exclusive`. TLC finds Start, Lend to 1, Early, Lend to 2.
  Both callers now own the slot. The callback regression awaits release and disposal
  before settling and checks that the second callback stays out.
