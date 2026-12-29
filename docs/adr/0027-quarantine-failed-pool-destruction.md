# Quarantine pool capacity after failed destruction

A connection can remain open after its close operation fails. Automatically replacing it could exceed the physical connection limit, so quarantine the slot until explicit reconciliation or pool closure. Repeated failures can exhaust usable capacity, which makes diagnostics and visibility into remaining capacity essential.

While the pool is open a quarantined slot still occupies a slot in `size`, because the resource might still exist, and reduces `usableCapacity` by one. Closure ends quarantine and its slot accounting: previously quarantined slots leave `size` and their records leave `destructionFailures`, so `size` reaches zero once the close drain finishes even when some destructions failed. Failures from before closure were already reported through `onDiagnostic` and are not reported again by `close()`; failures from work that settles during shutdown reach both `onDiagnostic` and `close()`.
