# Resilience

Developers can use resilience primitives directly or combine them into policies of their own.

## Language

**Primitive**:
A standalone resilience capability with its own public contract. A developer can use it without adopting a **Policy**.

**Policy**:
A rule that governs the execution of an operation. A **Policy** can combine **Primitives** to enforce that rule.
