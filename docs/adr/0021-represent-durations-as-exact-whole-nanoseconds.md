# Represent elapsed durations as exact whole nanoseconds

Repeated arithmetic on fractional milliseconds can accumulate rounding errors before a timer is even set. We count whole nanoseconds and require explicit Duration values at public time boundaries, accepting conversion costs to keep units unambiguous. A count is held as a number while that is exact and as a bigint beyond that, so arithmetic never rounds. Clock resolution and timer precision remain properties of the host.

## Considered options

- **Bigint for every count.** We did this first and dropped it. Every clock reading and calculation allocated, which was a measurable part of the cost of an operation, although counts that need a bigint are rare.
