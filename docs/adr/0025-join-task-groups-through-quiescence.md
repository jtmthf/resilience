# Join task groups through quiescence

A timed-out child can still use a connection that the caller plans to return to a pool after joining. A task group acts on the child's [outcome](0008-separate-operation-outcome-from-attempt-settlement.md) immediately but keeps tracking the child until quiescence. A caller can interrupt its own wait, while a child that ignores cancellation can delay group disposal indefinitely.
