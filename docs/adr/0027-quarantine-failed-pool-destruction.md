# Quarantine pool capacity after failed destruction

A connection can remain open after its close operation fails. Automatically replacing it could exceed the physical connection limit, so quarantine the slot until explicit reconciliation or pool closure. Repeated failures can exhaust usable capacity, which makes diagnostics and visibility into remaining capacity essential.
