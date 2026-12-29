---
'@resiliencejs/cancellation': patch
---

Complete scope disposal even when the deadline clock throws. Disposal detaches from the parent and external signal, releases timers and notifies listeners, and ignores the clock error. A timeout whose clock keeps failing after its work ends now reports that error as a policy failure instead of rejecting its outcome.
