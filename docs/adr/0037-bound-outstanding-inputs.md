# Bound outstanding inputs even when ordered delivery stalls

Not implemented yet.

If the first item stalls, a concurrency limit alone lets later results accumulate indefinitely behind it. Count each source read against a separate bound until its result is consumed or it leaves processing, including reads in progress, pending calls and buffered results.
Default this bound to concurrency and allow explicit increases. When the bound is full, pause intake even if a worker could run. Consumers can choose completion order when preserving input order costs too much throughput.
