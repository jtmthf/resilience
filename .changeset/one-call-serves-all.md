---
'@resiliencejs/sync': minor
---

Share one outstanding execution between callers that need the same thing with `Singleflight`. Each caller can stop waiting without disturbing the others, and nothing is cached once the work finishes.
