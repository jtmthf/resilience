# Reserve bulkhead capacity atomically

Acquiring global capacity before waiting for a saturated tenant can block unrelated tenants, and changing the order merely moves the problem to another dimension.
Coordinate all applicable limits inside one bulkhead so a request reserves every required share together or none.
This confines atomic acquisition to limits managed by the same bulkhead.
