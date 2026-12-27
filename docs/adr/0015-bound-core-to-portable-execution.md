# Keep @resiliencejs/core focused on portable execution resilience

Give application developers one import for everyday execution while keeping installation costs and public compatibility commitments predictable as the SDK grows. `@resiliencejs/core` explicitly re-exports selected APIs from independently usable packages, preserving their implementations and type identities. Tree-shaking can reduce a bundle, but every re-export still adds a public contract and can expand the installation dependency graph.

Include APIs that materially simplify common logical operations, work without external infrastructure and meet the [portable baseline](0002-portable-core.md) without third-party runtime dependencies. Keep specialized testing utilities, host-specific implementations and infrastructure adapters in their own entry points. Expanding core into another capability area requires an explicit design decision during that phase. Future package names and boundaries remain open.
