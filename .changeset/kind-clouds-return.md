---
'@resiliencejs/cancellation': patch
---

Complete scope disposal even when the deadline clock throws. Disposal detaches from the parent and external signal, releases timers and notifies listeners, and ignores the clock error.
