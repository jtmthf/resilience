---
'@resiliencejs/admission': minor
---

Stop an application in stages with `Shutdown`. Name the components of each stage and how to stop them. `run()` asks a whole stage to stop at once, and begins the next one when all of it has finished, even if something failed. After `grace` it asks what is left to cancel, and after `cancellationWait` it reports what is still running. Later stages then stay open until that has finished, so nothing closes while it is in use. Everyone who calls `run()` shares one shutdown and its report, and can interrupt just their own wait. `quiescence` tells when everything has stopped and includes late failures. Follow the progress with `snapshot()` or `onEvent`, or declare the shutdown with `await using`, which throws a `ShutdownError` unless everything stopped cleanly.
