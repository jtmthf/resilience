# Select admissions before semaphore acquisition

Submitting every waiting request to a semaphore would commit the gate to [arrival order](0024-preserve-arrival-order-for-weighted-acquisitions.md) before it could apply fairness or priority.
Keep waiting requests in the admission layer and acquire capacity only for selected work.
This leaves the gate responsible for waking eligible requests when capacity returns and preserves one ordering decision per admission.
