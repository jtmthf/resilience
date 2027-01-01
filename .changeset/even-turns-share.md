---
'@resiliencejs/admission': minor
---

Share what leaves a `Queue` between groups with `order.fairBy` and `order.share`, by weight and with weighted deficit round robin. The rest of the order, including `order.schedule`, then applies within each group. `QueueSnapshot` and events gain `activeGroups`.
