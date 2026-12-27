# Retain cancelled flights until work finishes

If the last caller cancels sandbox provisioning, immediately freeing the key could let a second caller provision a duplicate while the first request continues. Request cancellation and retain the key until the work finishes. New callers wait for a fresh flight and can interrupt their own wait, even if the previous work never stops.
