# Check parent expiry before a child's aborted signal

When a deadline timer runs late, checking the child's aborted signal first would let an unrelated read of the parent change which cancellation source the child reports. Child creation therefore checks the parent's effective deadline as part of establishing the parent's cancellation state, even if that requires reading a clock and notifying existing listeners. If the parent remains active, an already-aborted signal still wins before the child checks its own deadline.
