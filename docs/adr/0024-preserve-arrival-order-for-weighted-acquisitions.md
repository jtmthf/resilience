# Preserve arrival order for weighted acquisitions

A steady stream of small requests can starve an older, heavier request if each arrival can take whatever capacity is free. Serve requests in arrival order, including immediate acquisition attempts, even when this leaves capacity idle.

After a resize, the first request can block everyone behind it until capacity grows or the request leaves. An immutable maximum lets the semaphore reject impossible weights up front while allowing callers to wait for an intentional increase.
