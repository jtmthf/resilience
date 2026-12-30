# Phase 4 execution baseline

The revision identifies the measured packages and lockfile. Local changes to reporting added
precision and metadata. The [scenarios](src/scenarios.ts) and [measurement](src/measure.ts)
were unchanged. See [Comparing revisions](README.md#comparing-revisions) before using these numbers.

## Guarantees and checks

Every row checks one operation's native promise, result and work count before sampling.
The checks establish equivalent work on the measured path. They do not exercise expiry or
cancellation. Resilience also tracks attempts, classifies outcomes and checks whether repeating
the operation is safe. The handwritten versions provide only the control flow in each description.

- Retry and recovery allow three attempts with a fixed 1 ms delay between failures and retries.
  Resilience uses read-only semantics. Recovery measures aggregate throughput at concurrency 1,000.
- Timeout and pipeline read the signal when supplied. The handwritten timeout races the work
  against an aborting timer. Cockatiel uses aggressive timeout. The p-timeout and Opossum rows
  supply no signal. Opossum also runs a circuit breaker and collects statistics.
- Fallback returns a constant on failure. Pipeline wraps retries with that fallback and gives
  each attempt its own 10 s timeout.

## Measurements

Time is the median of three round means with their minimum and maximum in µs/op.
KB/op estimates allocated bytes divided by 1,000 in a separate run with a larger young generation.
Each case runs in an isolated process and the order changes each round.

Revision 829fa5708b629dee7966894108f12661ebbd6e6e
Node.js v26.15.1, Apple M2, darwin 27.3.0 arm64

### retry

Retry, up to 3 calls. The first succeeds.

Checked a native promise resolving to `value` after 1 work call. Concurrency 1.

| Library             | µs/op |       Range | KB/op |
| ------------------- | ----: | ----------: | ----: |
| hand-written        | 0.106 | 0.088–0.214 | 0.530 |
| cockatiel           | 0.140 | 0.139–0.150 | 1.128 |
| resilience          | 0.143 | 0.134–0.438 | 0.742 |
| p-retry             | 0.235 | 0.185–0.493 | 1.108 |
| async-retry         | 0.456 | 0.423–0.586 | 2.569 |
| effect              | 0.804 | 0.799–0.943 | 4.302 |
| exponential-backoff | 0.947 | 0.838–0.996 | 9.131 |

### timeout

Timeout of 10 s. The work reads its signal, if it gets one, and finishes in time.

Checked a native promise resolving to `value` after 1 work call. Concurrency 1.

| Library                           | µs/op |       Range | KB/op |
| --------------------------------- | ----: | ----------: | ----: |
| opossum (no signal, with breaker) | 0.544 | 0.525–2.181 | 1.525 |
| hand-written                      | 0.555 | 0.473–0.593 | 2.106 |
| cockatiel                         | 1.922 | 1.173–4.769 | 5.026 |
| effect                            | 2.136 | 2.035–2.205 | 8.511 |
| resilience                        | 2.455 | 1.793–2.661 | 6.534 |
| p-timeout (no signal)             | 6.151 | 3.195–6.519 | 3.558 |

### fallback

Fallback to a constant. The work fails.

Checked a native promise resolving to `fallback` after 1 work call. Concurrency 1.

| Library      | µs/op |        Range | KB/op |
| ------------ | ----: | -----------: | ----: |
| hand-written | 0.434 |  0.373–0.600 | 0.470 |
| cockatiel    | 0.578 |  0.538–0.579 | 1.303 |
| resilience   | 0.612 |  0.450–0.877 | 1.095 |
| effect       | 1.682 | 0.758–12.824 | 2.773 |

### pipeline

Fallback around retry around a timeout for each call. The first call succeeds.

Checked a native promise resolving to `value` after 1 work call. Concurrency 1.

| Library                         | µs/op |       Range |  KB/op |
| ------------------------------- | ----: | ----------: | -----: |
| hand-written                    | 0.558 | 0.545–1.850 |  2.728 |
| cockatiel                       | 1.754 | 1.696–1.829 |  8.832 |
| resilience                      | 2.203 | 2.152–3.190 |  8.146 |
| effect                          | 3.341 | 3.059–4.075 | 11.274 |
| p-retry + p-timeout (no signal) | 5.171 | 4.769–7.975 |  4.866 |

### recovery

Retry that recovers on the third call after two 1 ms delays, with 1,000 operations at once.

Checked a native promise resolving to `value` after 3 work calls. Concurrency 1000.

| Library             |  µs/op |         Range |  KB/op |
| ------------------- | -----: | ------------: | -----: |
| resilience          |  4.272 |   4.270–5.533 |  3.862 |
| hand-written        |  4.429 |   3.712–8.309 |  2.688 |
| cockatiel           |  4.508 |   4.037–6.194 |  4.561 |
| async-retry         |  4.762 |   4.200–4.763 |  5.069 |
| p-retry             |  5.228 |   5.184–6.418 |  6.682 |
| exponential-backoff |  8.810 |  8.588–13.585 | 22.107 |
| effect              | 13.085 | 10.115–24.166 | 18.025 |

## Worked comparison

To measure repeatability, A and B used the same package revision and host above. The first
A is the full run. The other runs selected only pipeline. No builds or tests ran alongside them.

| Order    | A µs/op (range)     | B µs/op (range)      | B/A time change | A KB/op | B KB/op |
| -------- | ------------------- | -------------------- | --------------- | ------- | ------- |
| A then B | 2.203 (2.152–3.190) | 2.412 (2.387–2.422)  | +9.5%           | 8.146   | 8.117   |
| B then A | 2.851 (2.247–3.219) | 2.248 (2.207–20.589) | −21.2%          | 7.999   | 9.306   |
| A then B | 2.135 (2.113–2.137) | 2.220 (2.124–2.256)  | +4.0%           | 8.020   | 8.012   |

The first pair crossed the slowdown threshold (2.412 ÷ 2.203 ≈ 1.095). The second crossed
the allocation threshold (9.306 ÷ 7.999 ≈ 1.163). The median paired changes were +4.0% time
and −0.1% allocation. Neither signal persisted. The 20.589 µs outlier shows why a release
decision needs fresh paired measurements on an idle host.

## Comparing the reporting change

On the same host and Node version, three `node fixtures/bench/src/main.ts pipeline` runs of
`ad9c6f43748fd4236b310f53fbbe1ae748bfbef5` produced the following Resilience results.
The library code and guarantees are unchanged from `829fa57`.

| Run | µs/op | Range       | KB/op |
| --- | ----- | ----------- | ----- |
| 1   | 2.176 | 2.119–2.252 | 9.394 |
| 2   | 2.232 | 2.168–2.481 | 8.046 |
| 3   | 2.692 | 2.159–5.989 | 8.399 |

Against the original pipeline row, the first allocation estimate rose 15.3%, prompting
two repeats. The median of the three runs was 2.232 µs/op (+1.3% against 2.203) and
8.399 KB/op (+3.1% against 8.146). This illustrates comparing reports across revisions.
The base runs preceded the candidate runs, so use the alternating procedure in the README
for a merge decision.

## Cheaper operations

Compares revision 4bb7fa0 with the change that added this section, on Node.js v26.15.1 and an Apple
M2 (darwin 27.3.0 arm64). Both used the scenarios and harness of the change. Each value is the median
of alternating processes, five for each execution scenario and three for each synchronization one,
with their minimum and maximum in ns/op.

| Scenario                        | Before (range)         | After (range)          | Speedup |
| ------------------------------- | ---------------------- | ---------------------- | ------: |
| retry                           | 124 (122–125)          | 117 (116–118)          |   1.06× |
| fallback                        | 445 (442–460)          | 435 (431–439)          |   1.02× |
| recovery                        | 4,632 (4,410–4,728)    | 4,702 (4,583–4,725)    |   0.99× |
| timeout                         | 1,773 (1,741–1,826)    | 929 (921–939)          |   1.91× |
| pipeline                        | 2,166 (2,161–2,215)    | 939 (937–954)          |   2.31× |
| composed-per-call               | 11,972 (11,833–12,873) | 6,907 (6,792–7,473)    |   1.73× |
| start                           | 2,401 (2,358–2,440)    | 1,017 (977–1,040)      |   2.36× |
| external-signal                 | 3,568 (3,551–3,885)    | 1,444 (1,401–1,505)    |   2.47× |
| external-signal, with a timeout | 6,551 (6,520–6,730)    | 3,380 (3,274–3,488)    |   1.94× |
| nested                          | 4,810 (4,789–4,873)    | 2,708 (2,644–3,114)    |   1.78× |
| observed                        | 6,385 (6,335–7,023)    | 1,847 (1,832–1,948)    |   3.46× |
| observed, with the pipeline     | 15,630 (15,503–16,834) | 6,956 (6,775–7,121)    |   2.25× |
| task-group                      | 528 (509–570)          | 166 (161–169)          |   3.18× |
| task-group-nested               | 16,563 (15,759–16,565) | 10,675 (10,608–10,774) |   1.55× |
| task-group-failure              | 2,378 (2,266–2,393)    | 1,361 (1,348–1,373)    |   1.75× |
| flight-reuse                    | 732 (728–735)          | 248 (239–253)          |   2.95× |
| flight-unique                   | 739 (736–739)          | 252 (246–263)          |   2.93× |
| pool-create                     | 645 (636–648)          | 442 (432–446)          |   1.46× |
| pool-replace                    | 864 (826–874)          | 644 (638–644)          |   1.34× |
| pool-shutdown                   | 2,862 (2,858–2,931)    | 944 (924–947)          |   3.03× |

`task-group-churn`, `flight-crowd` and `permit` did not change beyond their ranges. In the same session
the hand-written code took 95 ns for `retry`, 472 ns for `timeout` and 545 ns for `pipeline`, and
Cockatiel 144 ns, 1,194 ns and 1,743 ns.
