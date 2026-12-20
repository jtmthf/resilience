# Anchor execution deadlines to monotonic time

Convert an absolute wall-clock target into a remaining budget once at construction and track that budget on the same monotonic timeline as relative deadlines. Later wall-clock corrections cannot extend or shorten an operation's budget, even if the original target now appears to be in the future or past. Calendar scheduling would require different semantics.
