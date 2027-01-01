---
'@resiliencejs/time': patch
'@resiliencejs/cancellation': patch
'@resiliencejs/schedule': patch
'@resiliencejs/execution': patch
'@resiliencejs/policies': patch
'@resiliencejs/sync': patch
'@resiliencejs/admission': patch
'@resiliencejs/core': patch
'@resiliencejs/neverthrow': patch
---

Add less to a bundle when it imports only part of a package. `readOnly` falls from 19.3 kB to 0.2 kB gzipped and `Semaphore` from 14.8 kB to 7.2 kB. Without a bundler, Node.js loads more files and takes longer to start.
