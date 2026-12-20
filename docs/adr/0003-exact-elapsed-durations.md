# Represent elapsed durations as whole nanoseconds

Repeated arithmetic on fractional milliseconds can accumulate rounding errors before a timer is even set. We use bigint nanoseconds internally and require explicit Duration values at public time boundaries, accepting conversion costs to keep arithmetic exact and units unambiguous. Clock resolution and timer precision remain properties of the host.
