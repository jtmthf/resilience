---
'@resiliencejs/sync': minor
---

Check recycled resources with the `validate` option of `ResourcePool`. The pool destroys an unhealthy resource and lends another idle one or a new one instead. A check whose caller leaves continues, and `validating` counts the checks that have yet to settle.
