# Share common synchronization primitives through core

Under [ADR 0015](0015-bound-core-to-portable-execution.md), re-export the sync implementations of
`Mutex`, `Semaphore`, its `Permit`, `Singleflight`, `TaskGroup` and `withTaskGroup`. They cover
exclusive updates, concurrency limits, duplicate requests and child lifetimes around ordinary
operations. Keep specialized coordination, pooling and keyed locks in sync.

Before changing core at b5f6acb, building and packing sync with pnpm added one package
(49,612 bytes compressed, 190,313 bytes of files). Core already depends on all its runtime
dependencies. There are no new third-party dependencies.

To compare bundles, re-export all built core exports through a temporary module in
fixtures/compat, then add the six named re-exports from sync. Bundle an entry re-exporting
either `retry` alone or everything from that module with esbuild 0.28.2, minified browser ESM,
target ES2024. Measure the output bytes and Node gzip size.

| Entry       |   Before (gzip) | With sync (gzip) |
| ----------- | --------------: | ---------------: |
| retry       | 74,662 (22,845) |  74,662 (22,845) |
| All exports | 84,470 (25,678) | 115,704 (34,398) |

Accept the installation cost and larger full bundle because consumers can tree-shake the
unused exports and mix direct and core imports without duplicating ownership types.
