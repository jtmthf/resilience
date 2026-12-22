# Report cleanup failures separately from execution outcomes

A payment can succeed even when releasing its connection fails. Treating that cleanup failure as an execution failure could lead a retry policy to charge the customer twice. Report disposal failures through diagnostics and lifecycle events while preserving the execution outcome, whether cleanup runs before or after settlement.
