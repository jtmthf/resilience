# Keep core behavior portable across runtimes

Developers should be able to move a primitive or policy between supported Node.js, Bun, Deno, browser and edge environments without changing its observable semantics. Core packages use shared platform capabilities and have no third-party runtime dependencies, which limits the APIs and libraries available to them. Runtime-specific capabilities and external infrastructure belong in optional adapters that can carry their own dependencies.
