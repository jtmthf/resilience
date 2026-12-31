---
'@resiliencejs/admission': minor
---

Choose with `order` which value leaves a `Queue` next. `{ priority }` serves larger numbers first, and `{ compare }` sorts with a comparator, for example by deadline. Values that rank the same keep their arrival order. If ranking a value fails, its producer keeps it. A new `producer.failed` event reports this for a producer that was waiting.
