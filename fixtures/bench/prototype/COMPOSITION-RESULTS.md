# Composition measurements

X runs the extensible policy interpreter with safety checks. A runs the fixed policy order. Core is the existing Promise SDK.

P runs a Promise, E runs Effect. Time and estimated bytes per operation show median (minimum–maximum). The last two columns compare X to A within each adapter using the median of paired ratios. Contended time is elapsed batch time divided by 16.

| Workload | Path |               µs/op |            Bytes/op | X vs A time | X vs A bytes |
| -------- | ---- | ------------------: | ------------------: | ----------: | -----------: |
| single   | core |    0.30 (0.29–0.72) |       872 (871–889) |             |              |
| single   | PA   |    0.77 (0.62–1.13) |    1795 (1793–1812) |             |              |
| single   | PX   |    1.98 (1.97–4.50) |    4818 (4816–4820) |      218.7% |       168.4% |
| single   | EA   |    2.34 (2.10–3.20) |    3408 (3402–3409) |             |              |
| single   | EX   |    4.90 (4.14–5.00) |    5901 (5856–5902) |       96.9% |        73.1% |
| pipeline | core |  10.34 (9.21–10.42) | 12505 (12475–12626) |             |              |
| pipeline | PA   |    1.60 (1.52–1.84) |    3718 (3717–3723) |             |              |
| pipeline | PX   |    6.85 (5.94–7.10) | 12820 (12820–12823) |      290.3% |       244.9% |
| pipeline | EA   |    3.46 (3.30–3.48) |    5825 (5822–5826) |             |              |
| pipeline | EX   | 10.28 (10.04–11.95) | 15020 (15020–15031) |      195.6% |       158.0% |
| retry    | core | 28.20 (27.76–31.03) | 29292 (29242–29359) |             |              |
| retry    | PA   |    5.90 (5.89–6.02) | 10233 (10233–10238) |             |              |
| retry    | PX   | 15.11 (15.05–26.01) | 25370 (25354–25385) |      156.0% |       147.9% |
| retry    | EA   |    6.68 (6.35–7.14) | 12045 (11913–12053) |             |              |
| retry    | EX   | 20.93 (19.96–23.64) | 29653 (29617–29666) |      229.5% |       146.2% |
