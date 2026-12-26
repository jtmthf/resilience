# Require explicit operation semantics for retry, repeat and polling

Omitted semantics receive non-idempotent safeguards in the kernel, which can leave callers wondering why a configured retry ran only once. Require callers to declare semantics on the work or at execution, since a shared pipeline can run operations with different effects. Surface omissions through TypeScript where possible and validate before execution at runtime, including when dynamic composition hides the requirement.

An explicit non-idempotent declaration satisfies the configuration requirement. The kernel still [checks every physical invocation](0010-enforce-repetition-safety-at-invocation.md) against prior effects and outstanding work.
