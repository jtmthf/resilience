# Checking the protocol models faster

This initial comparison used the [original TLC suite](https://github.com/jtmthf/resilience/blob/44ed722/models/check.sh). The subsequent [large-model benchmark](large-model-benchmarks.md) led us to adopt TLX for all configurations in CI. The [model guide](../../models/README.md) explains how to run both checkers.

The original suite launched four processes at a time with one worker each. It excluded the 12 large cases. Of the remaining 157, 131 deliberately break a rule. Startup, compilation and counterexample generation therefore matter alongside throughput on large successful searches.

## Local measurements

Median elapsed milliseconds over three sequential launches per case on macOS arm64, with one worker and existing caches. Timings include process startup, compilation during the run and trace output to a file. They exclude installation and the shell wrapper. Each run used the original TLA+ and configuration files.

| Checker                                                                             | Permit | Lost grant (safety) | Lost grant (liveness) | Latch |
| ----------------------------------------------------------------------------------- | -----: | ------------------: | --------------------: | ----: |
| TLC 1.7.4                                                                           |  2,125 |                 923 |                 1,555 | 1,354 |
| [TLZ 0.7.0](https://github.com/nevindra/tlz/releases/tag/v0.7.0)                    |     71 |                  19 |                    31 |    16 |
| [TLX 0.4.1](https://github.com/tlaplus-x/tlx/releases/tag/v0.4.1)                   |    215 |                 145 |                   143 |    29 |
| [WarpSpec 0.4.0](https://github.com/praveenperera/warpspec/releases/tag/v0.4.0) CPU |    418 |                  21 |                   132 |    98 |
| [IronTLA 1.6.2](https://github.com/miolini/irontla/tree/v1.6.2)                     |  Error |                   6 |                 Error |    23 |

TLZ, TLX and WarpSpec matched TLC on [Permit](../../models/semaphore/Permit.cfg) and [Latch](../../models/latch/Latch.cfg) with 828 and 401 distinct states. They caught the [Conserved invariant violation](../../models/semaphore/Permit.lose-grant.cfg) and the [Served liveness violation](../../models/semaphore/Permit.lose-grant-served.cfg), returning 12 and 13 respectively. IronTLA caught the invariant violation and matched Latch, but exited 75 on both checks involving [Served](../../models/semaphore/Permit.tla#L190), reporting Head/Tail on an empty sequence.

WarpSpec selected its interpreter. Separate forced JIT and Metal attempts on Permit ran for over 30 seconds each before cancellation. The [later Metal runs](large-model-benchmarks.md) tested all 12 large configurations. The 6 ms IronTLA result covers only the safety failure.

### Default suite and larger searches

TLZ returned the expected exit category on all 157 default configurations. All 131 deliberate failures named the configured property and printed a state trace. This checks property names and the presence of traces, not the validity or minimality of every trace. Four checks ran at once. Two hit a 30-second cutoff and passed on retry with a 150-second limit. The 12 opt-in large configurations were excluded.

On the two [pool sizing cases](../../models/pool/README.md), TLZ reported interpreter execution because Zig was absent. Both checkers agreed on generated and distinct states. These are single-run observations under overlapping load, with elapsed times reported by the checkers, rounded to seconds.

| Configuration            | Distinct states |  TLC | TLZ interpreter |
| ------------------------ | --------------: | ---: | --------------: |
| Pool.sizing.cfg          |          89,941 | 11 s |            24 s |
| Pool.validate-sizing.cfg |         149,886 | 17 s |            39 s |

### When compilation pays off

On Pool.validate-sizing.cfg, TLZ with [Zig 0.17.1](https://ziglang.org/download/) hit its default 60-second timeout during compilation. With a longer timeout and no compiled model in cache, it took **60.96 s** end to end, including 59.97 s of compilation. A second launch took **0.91 s** with the cached binary. Both completed runs matched TLC's 1,228,920 generated states, 149,886 distinct states and depth 18.

From `models/pool`, run twice with the same initially empty `TLZ_CACHE` directory and Zig on PATH.

```sh
tlz check --compiled --timeout 240 --workers 1 --max-mem 2G -config Pool.validate-sizing.cfg Pool.tla
```

At these timings, compiling pays off around the fourth run of an unchanged configuration. Before changing CI, compare end-to-end cold and cached suite times on the CI host, including cache misses after model edits. Check trace validity and shortest counterexamples against TLC. This initial pass exercised only TLZ across all 157 cases.

### Reproducing the sample

Run from the module directory, setting `cfg` to the configuration filename and `module` to the part before its first dot. Use the [pinned Java and TLC jar](../../mise.toml) and set `TLA2TOOLS` as in the [runner](../../models/check.sh). IronTLA was built from source with LLVM 22. The other alternatives used release binaries. TLZ needed an explicit memory limit because it could not detect RAM in the sandbox.

```sh
java -XX:+UseParallelGC -cp "$TLA2TOOLS" tlc2.TLC -workers 1 -config "$cfg" "$module"
tlz check --max-mem 2G --workers 1 -config "$cfg" "$module.tla"
tlx check "$module.tla" -config "$cfg"
warpspec check --cpu --threads 1 "$module.tla" "$cfg"
irontla -workers 1 -config "$cfg" "$module.tla"
```

## What must agree with TLC

Use [TLC 1.7.4](../../mise.toml) as the reference. The [runner](../../models/check.sh) accepts exit 0 for a good model and 12 or 13 for a deliberate violation. Compare the failed property and trace as well. A crash, unsupported expression or skipped liveness check cannot establish the [expected result](../../models/README.md#adding-a-model).

In particular, [AutoReset](../../models/signal/AutoReset.tla) asks whether repeated set actions imply eventual service for each waiter, under weak fairness. [Permit](../../models/semaphore/Permit.tla) conditions service on available capacity. [ReadWrite](../../models/semaphore/ReadWrite.tla) extends Permit locally. [Pool](../../models/pool/Pool.tla) checks eventual stability under fairness on disjunctions of actions. These are useful tests of how each backend handles the actual formulas.

## What the projects measured

The figures below come from different machines, models and timing methods. They cannot rank the checkers on this suite.

- **tlx** reports a [median 7.96× speedup over TLC](https://github.com/tlaplus-x/tlx/blob/main/docs/performance.md#summary) across 179 matched single-worker corpus cases in `-tlc` mode, ranging from 0.24× to 1,633.88×. The timed runs can reuse compiled code. [`-tlc -workers 1`](https://github.com/tlaplus-x/tlx#compatibility-with-tlc) is the closest comparison for state counts. Default reductions can change counts, and early liveness failures can vary even with one worker.
- **WarpSpec** explicitly [documents the repeated-action formula](https://github.com/praveenperera/warpspec/blob/master/docs/architecture.md#liveness) used by AutoReset, quantified fairness and temporal implication. Its [M4 Pro liveness results](https://github.com/praveenperera/warpspec/blob/master/docs/benchmarks.md) show why to measure CPU first. Metal took 647 ms against 513 ms on CPU for EWD998, but 134 ms against 578 ms for cf1s_folklore. Both exclude compilation.
- **IronTLA** [documents fairness and general temporal checking](https://github.com/miolini/irontla#readme). Its [v0.18.0 benchmark](https://github.com/miolini/irontla#readme) reports a warm one-thread Chandy–Lamport run with symmetry and liveness in 5.25 s against 6.73 s for WarpSpec 0.4.0. That comparison gives no direct estimate against our pinned TLC.
- **tlz** [documents local modules and TLC exit codes](https://github.com/nevindra/tlz#usage). Its [compiled backend](https://github.com/nevindra/tlz#whats-supported) handles common temporal patterns, with general formulas handled by the interpreter. Check which path handles AutoReset before extrapolating from its [warm 16-thread SeqQueue15M benchmark](https://github.com/nevindra/tlz#benchmarks), 527 ms against 818 ms for WarpSpec 0.4.0 CPU JIT.
