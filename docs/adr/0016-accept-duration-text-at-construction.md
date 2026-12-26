# Accept duration text at configuration construction

ADR 0003 requires explicit Duration values at public time boundaries to keep arithmetic exact. Requiring callers to construct a Duration for every fixed interval or backoff bound adds ceremony without changing precision.

Public configuration inputs accept a Duration or a string parsed with `Duration.parse` when the schedule or policy is constructed. Normalize immediately so invalid text and bare numbers fail before a driver or operation exists. Constructed values, arithmetic and emitted results continue to use Duration, and zero and positivity rules apply after parsing.

This refines 0003's explicit-boundary rule for configuration inputs while keeping exact Duration arithmetic and host-facing timing boundaries.
