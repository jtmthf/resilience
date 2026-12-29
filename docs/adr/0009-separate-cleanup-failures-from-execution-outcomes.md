# Report cleanup failures separately from execution outcomes

A payment can succeed even when releasing its connection fails. Treating that cleanup failure as an execution failure could lead a retry policy to charge the customer twice. Report disposal failures through diagnostics and lifecycle events while preserving the execution outcome, whether cleanup runs before or after settlement.

A cancellation scope has no diagnostics channel, so a deadline time source that throws while the scope is disposed is ignored instead: disposal must still detach the scope, release timers and notify listeners without replacing the operation's outcome.
