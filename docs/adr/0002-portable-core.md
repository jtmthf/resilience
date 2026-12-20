# Keep core behavior portable across runtimes

Developers should be able to move a primitive or policy between supported Node.js, Bun, Deno, browser and edge environments without changing its observable semantics. Core packages use shared platform capabilities and have no third-party runtime dependencies, which limits the APIs and libraries available to them. Runtime-specific capabilities and external infrastructure belong in optional adapters that can carry their own dependencies.

Shared web standards qualify even when ECMAScript does not define them. Host-independent entry points must still type-check with ECMAScript declarations alone so consumers can use them without adopting a particular host's ambient types.

Target modern, actively supported runtimes. Require an ECMAScript feature once it reaches Stage 4, every minimum supported runtime implements the behavior, the minimum supported TypeScript version provides declarations and cross-runtime CI verifies equivalent behavior. Raising the minimum runtime for an already published package is a breaking change.
