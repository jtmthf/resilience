# Anchor relative deadline policies to the logical operation's start

A retry can re-enter a time policy after earlier attempts and backoff have consumed most of the budget. Measure a relative deadline from the logical operation's start so re-entry cannot extend it, and measure a timeout from each policy invocation so callers can give each attempt a fresh budget. Both narrow the inherited deadline and leave enforcement to the execution kernel.
