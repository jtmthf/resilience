# Task group

Run `pnpm check:models models/group/*.cfg`. With three single-use child identities and two
independent joiners TLC explored 574 distinct states. One identity can spawn another.
A join ends by interruption or delivery of a terminal result. The model abstracts away
the value or error delivered and the source of cancellation. A child failure that
cancels its siblings is Cancel followed by Finish in one turn. Disposal is Cancel
followed by Join.

- **Accounted**. Spawn adds to both live and tracked before entering user code.
  The implementation counts children before invocation and decrements once per
  settlement (Finish). A tracked handle finishes at quiescence, even if its outcome settles first. The Node retention test checks that it can forget completed
  promises and values while a sibling remains live.
- **Quiescent**. Join closes membership before inspecting the count. Deliver requires
  zero. Cancel closes membership and signals children. Interrupt withdraws only
  one wait. Neither subtracts a child. The portable tests replay the traces below.
- **Progress**. Every pending join eventually ends assuming each child eventually
  finishes and enabled deliveries are scheduled fairly. Safety needs neither assumption.
  A child awaiting its own join or ignoring cancellation forever can prevent progress.

Each negative configuration violates Quiescent while the first child is still live.

| Broken rule            | Shortest trace after initialization |
| ---------------------- | ----------------------------------- |
| RegisterFirst disabled | Spawn, reentrant Join               |
| DropOnCancel           | Spawn, Cancel, Join                 |
| DropOnInterrupt        | Spawn, Join, Interrupt, second Join |
