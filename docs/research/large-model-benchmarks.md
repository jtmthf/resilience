# Large TLA+ model benchmarks

**TLX was the fastest single mode to complete all 12 large configurations.** Its 22.705 s total was 28.1× faster than TLC (638.435 s) and 2.4× faster than the TLZ interpreter (55.144 s). For work on the two pool models, the TLZ interpreter was fastest. These results cover the opt-in checks at [44ed722](https://github.com/jtmthf/resilience/tree/44ed722/models). The [original 157-case suite](model-checkers.md) has a different workload.

For repeated local checks with an existing cache, the ten successful compiled TLZ runs plus the two interpreted pool runs sum to **4.380 s**. This combines individual measurements. It excludes building and maintaining the cache.

## Seconds per configuration

All completed checks agreed with TLC on the verdict and the generated and distinct state counts. No run disabled a property. Agreement on these passing configurations does not establish counterexample or trace equivalence. The serial eight-worker TLC runs reported different search depths from TLX on ReadWrite, Singleflight and Pool.validate. On Singleflight, TLC reported 26 with eight workers and 25 with one worker. TLX and both TLZ modes reported 25.

VM means the TLZ interpreter. The build column includes Zig compilation and checking under concurrent load. The other successful timings were measured serially. A dash means there was no successful compiled run to reuse. Timeout means the attempt exceeded 120 s. Nesting, XPC and Symmetry identify Metal failures described below.

| Configuration                                                 | Distinct states |     TLC |   TLX | TLZ VM | TLZ build + run | TLZ cached | WarpSpec JIT | WarpSpec Metal |
| ------------------------------------------------------------- | --------------: | ------: | ----: | -----: | --------------: | ---------: | -----------: | -------------: |
| [AutoReset](../../models/signal/AutoReset.large.cfg)          |           4,288 |   1.690 | 0.133 |  0.079 |          14.339 |      0.040 |        1.504 |        Nesting |
| [Latch](../../models/latch/Latch.large.cfg)                   |          10,431 |   3.094 | 0.078 |  0.136 |          14.873 |      0.078 |        0.183 |            XPC |
| [ReadWrite](../../models/semaphore/ReadWrite.large.cfg)       |          35,553 |  33.230 | 0.245 |  1.493 |          23.271 |      0.082 |      Timeout |        Timeout |
| [Permit](../../models/semaphore/Permit.large.cfg)             |          73,812 |  26.219 | 0.351 |  1.463 |          19.042 |      0.571 |      Timeout |        Timeout |
| [Singleflight](../../models/flight/Singleflight.large.cfg)    |          65,625 |  17.645 | 0.194 |  0.367 |          16.690 |      0.081 |        0.353 |            XPC |
| [Barrier](../../models/barrier/Barrier.large.cfg)             |         130,832 |   2.943 | 0.188 |  0.578 |          15.664 |      0.091 |        0.243 |       Symmetry |
| [Fifo.bounded](../../models/queue/Fifo.bounded.large.cfg)     |          86,278 |  22.164 | 0.254 |  0.759 |          24.626 |      0.137 |        1.337 |            XPC |
| [Pool](../../models/pool/Pool.large.cfg)                      |           9,486 |   1.699 | 7.061 |  0.308 |           Error |          — |      Timeout |        Timeout |
| [Pool.validate](../../models/pool/Pool.validate.large.cfg)    |          22,745 |   2.271 | 7.664 |  0.732 |           Error |          — |      Timeout |        Timeout |
| [Fifo](../../models/queue/Fifo.large.cfg)                     |         335,212 | 207.409 | 1.676 |  3.805 |          37.497 |      0.464 |        8.773 |        Nesting |
| [Rendezvous](../../models/queue/Rendezvous.large.cfg)         |         611,142 |  10.067 | 1.051 |  6.609 |          83.861 |      0.244 |       26.118 |        Nesting |
| [KeyedSemaphore](../../models/keyed/KeyedSemaphore.large.cfg) |       1,335,704 | 310.004 | 3.810 | 38.815 |          94.374 |      1.552 |      Timeout |        Timeout |

## What changed the result

- **TLX** spent 14.725 s of 22.705 s on the two pool configurations. In both runs it encountered a value of `failed` outside the initial representation and repeated lowering and code generation. TLZ's interpreter took 1.040 s across the pair. TLX reported no automatic reductions on the large checks.
- **TLZ** spent 38.815 s of its 55.144 s interpreter total on KeyedSemaphore. The cached executable finished that case in 1.552 s. Across the ten cases that compiled and checked successfully, the cached launches summed to 3.340 s. Compiling those ten and checking them the first time took about 344 s under overlapping load. Both compiled pool runs stopped at [Pool.tla line 258](../../models/pool/Pool.tla#L258) with `expected a string` and zero states. Both interpreter runs passed.
- **WarpSpec JIT** spent 24.1 s generating code and 1.67 s compiling it for Rendezvous, then 0.14 s searching. Its seven completed checks used Cranelift. ReadWrite, Permit, Pool, Pool.validate and KeyedSemaphore exceeded 120 seconds on both forced WarpSpec backends. Those attempts emitted no diagnostic before cutoff, so the stalled phase is unknown.
- **WarpSpec GPU** detected Apple M2 Metal. The Metal compiler rejected generated shaders for AutoReset, Fifo and Rendezvous at its nesting limit of 256. The compiler connection failed after retries for Latch, Singleflight and Fifo.bounded. WarpSpec declined Barrier because its Metal liveness pass does not support the configured symmetry. The remaining five timed out. No GPU throughput estimate is available.

## Measurement method

The host was an Apple M2 with eight CPU cores and 16 GiB of memory. I copied the 12 then-optional configurations and their modules at commit `44ed722` without editing them. I retained symmetry, fairness and all configured properties. I used the [repository's Java and TLC versions](../../mise.toml) and the [large-case worker policy](../../models/check.sh). The alternatives were [TLX 0.4.1](https://github.com/tlaplus-x/tlx/releases/tag/v0.4.1), [TLZ 0.7.0](https://github.com/nevindra/tlz/releases/tag/v0.7.0) with Zig 0.17.1 and [WarpSpec 0.4.0](https://github.com/praveenperera/warpspec/releases/tag/v0.4.0).

The first pass ran several tools concurrently to test coverage. A second pass ran successful checks one at a time with automatic CPU worker counts. The table uses those serial measurements for TLC, TLX, the TLZ interpreter, cached TLZ and successful WarpSpec JIT runs. Each cell is one wall-clock measurement including startup and output redirection to a file. TLX and JIT started the serial pass with fresh tool caches. Treat small differences cautiously.

The TLZ build column and the unsuccessful WarpSpec attempts come from the overlapping pass. WarpSpec had a 120 s cutoff. Its timeouts cannot establish how long a dedicated run would take. TLZ builds had 240 s, extended to 480 s for Pool.validate. Cached TLZ timings require an unchanged model and an existing binary. Tool installation is excluded. Totals use unrounded measurements and cover only the indicated configurations.

### Commands

From the protocol's directory, set `cfg` to the configuration filename, `module` to the part before the first dot and `TLA2TOOLS` to the pinned jar. Use an empty `TLZ_CACHE` for the first compiled pass and the same directory for the cached pass.

```sh
tmp=$(mktemp -d)
java -XX:+UseParallelGC -cp "$TLA2TOOLS" tlc2.TLC -workers auto -metadir "$tmp/states" -config "$cfg" "$module"
tlx check "$module.tla" -workers auto -config "$cfg"
tlz check --interp --workers auto --max-mem 5G --timeout 0 -config "$cfg" "$module.tla"
tlz check --compiled --workers auto --max-mem 5G --timeout 0 -config "$cfg" "$module.tla"
warpspec check --cpu --cpu-backend jit --threads auto "$module.tla" "$cfg"
warpspec check --gpu "$module.tla" "$cfg"
```
