# Resilience roadmap

Build a portable TypeScript SDK for controlling how work executes and consumes resources. Developers can use primitives directly, compose policies, then share state across operations through named resources. The SDK works locally on its own. Distributed coordination and centralized management are optional layers.

## Using the roadmap in a spec session

Locate the proposed work by phase and task number. These numbers refer to the original design plan and are independent of GitHub issue numbers. Check the relevant phase doc, GitHub spec and [ADRs](adr/) for agreed scope and decisions. Use the [glossary](../GLOSSARY.md) for terminology. Later phases describe possible consumers and leave their APIs and package boundaries open.

Start with a workload and specify the smallest useful, testable increment. For example, a shared HTTP client can exercise cancellation and retry safety early. Consider bringing a basic Fetch adapter forward for that purpose while keeping protocol details outside the portable core. Other useful workloads include sandbox provisioning, a model gateway and an agent harness.

## M1 · Usable execution SDK

1. **[Project foundation](phase-1.md) (1–6)** — Prove independent builds, tests, benchmarks and release preparation.
2. **[Time and cancellation](phase-2.md) (7–18)** — Provide clocks, deadlines, cancellation scopes, schedules, backoff and jitter with deterministic tests.
3. **[Execution kernel](phase-3.md) (19–29)** — Separate logical operations from physical attempts. Define context, outcomes, classification, repetition safety, scopes, policy composition and lifecycle events.
4. **[First policies](phase-4.md) (30–37)** — Timeout, deadline enforcement, retry, repeat, polling, fallback, conditional policies and composition tests.

**[One ordered list of policies](https://github.com/jtmthf/resilience/issues/296) replaces the API of phases 3 and 4.** Use that spec for new work on policies. The phase docs describe what is released today.

**Task 37 is the first adoption target.** Exercise a total deadline around retries with a timeout per attempt. Compare the reverse nesting of timeout and retry. Test cancellation and deadline expiry during backoff, unsafe repetition while work is outstanding, and fallback after exhaustion. Use real workload feedback to guide further abstractions.

## M2 · Resource management and failure isolation

After the kernel, first policies, synchronization and health measurement can progress independently. Synchronization supports both admission and budgets. Health observations feed circuit breakers.

5. **[Synchronization and resource ownership](phase-5.md) (38–48)** — Permits, locks, task groups, pools and singleflight with explicit cancellation and cleanup.
6. **[Queues and admission control](phase-6.md) (49–60)** — Bounded waiting, fairness, backpressure, concurrency limits, bulkheads, load shedding and draining.
   - **Follow-up to task 44** — Use dynamic registration for draining. Defer a separate phaser until a workload needs membership changes across generations.
   - **Follow-up to task 48** — Bound active keys without evicting live keys. Coordinate atomic acquisition within a bulkhead and defer general multi-key acquisition across unrelated primitives.
7. **Budgets and rate limiting (61–74)** — Reserve and settle shared allowances across attempts and child operations. Bound retry amplification.
8. **Statistics and failure detection (75–87)** — Rolling observations, latency distributions, thresholds, health checks and watchdogs.
9. **Circuit breaking and isolation (88–96)** — Isolate failure domains, probe recovery and gradually restore traffic.

## M3 · Production SDK

10. **Named resilient resources (97–107)** — Combine policies, admission, budgets and health state per dependency. Resolve overrides, validate ordering and manage resource lifetimes.
    - **Follow-up to task 48** — Define per-resource capacity overrides, resizing and the lifetime of configuration after an idle key is reclaimed.
11. **Production observability (108–116)** — Build metrics, traces, logs and decision explanations on kernel events. Distinguish caller demand from downstream attempts.

Validate against production workloads before considering a stable major release.

## M4 · Adaptive, distributed and durable resilience

12. **Redundancy, hedging and failover (117–132)** — Route across endpoints and bound speculative work.
13. **Adaptive resilience (133–146)** — Use health and budget signals to adjust limits, retries and routing.
14. **Caching and graceful degradation (147–158)** — Coalesce refreshes, serve stale data when appropriate and expose partial results.
15. **Distributed coordination (159–174)** — Share leases, quotas and selected state through optional coordinators. Define behavior during partitions and crashes.
16. **Reliable execution and delivery (175–189)** — Support idempotency, deduplication, checkpoints, replay and reconciliation through existing durable systems.

## M5 · Integrations, simulation and optional management

17. **Streaming and persistent connections (190–200)** — Manage backpressure, timeouts, reconnects and safe resumption.
18. **Infrastructure and protocol integrations (201–213)** — Adapt HTTP, RPC, databases, messaging and workers. Account for retries already performed by clients.
19. **Agent and LLM resilience (214–229)** — Combine routing, streaming, token and cost budgets, tool isolation and progress checks.
20. **Advanced testing, chaos and simulation (230–241)** — Give SDK consumers fault injection, workload simulation, trace replay and policy comparison. Use deterministic tests throughout development.
21. **Optional control plane (242–251)** — Build centralized configuration, health views, incident overrides and progressive rollout as a separate product.
