# Native Effect measurements

U runs bare Effect. N adds the native reservation guard. X runs the extensible interpreter.

P runs a Promise, E runs Effect. Time and estimated bytes per operation show median (minimum–maximum). The last two columns compare N to U within each adapter using the median of paired ratios. Contended time is elapsed batch time divided by 16.

| Workload | Path |               µs/op |            Bytes/op | N vs U time | N vs U bytes |
| -------- | ---- | ------------------: | ------------------: | ----------: | -----------: |
| single   | EU   |    0.90 (0.89–0.96) |    3392 (3391–3393) |             |              |
| single   | EN   |    1.89 (1.89–1.95) |    6619 (6618–6619) |      111.1% |        95.1% |
| single   | EX   |    2.38 (2.30–2.46) |    5892 (5849–5917) |             |              |
| pipeline | EU   |    1.97 (1.74–2.05) |    6283 (6280–6331) |             |              |
| pipeline | EN   |    3.19 (3.18–3.65) | 11590 (11577–11661) |       82.7% |        84.3% |
| pipeline | EX   |    6.86 (6.58–7.36) | 15018 (15018–15143) |             |              |
| retry    | EU   | 41.62 (41.54–41.82) | 24809 (24789–24917) |             |              |
| retry    | EN   | 48.87 (48.40–49.41) | 35222 (35116–35340) |       16.8% |        41.5% |
| retry    | EX   | 14.91 (13.18–15.77) | 29354 (29352–29376) |             |              |
