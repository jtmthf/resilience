---
'@resiliencejs/cancellation': patch
---

Abort every descendant of a cancelled scope with the first reason that reached it, even if a custom clock or timer uses the scopes meanwhile.
