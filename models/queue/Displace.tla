------------------------------ MODULE Displace ------------------------------
\* Evicting the lowest-ranked items of the queue in Order.tla. An item that does not fit takes the place of
\* items that rank lower, or is discarded if those would not make enough room.
\* Ranking the item can fail, which changes nothing and needs no action. The queue then decides and commits
\* without running application code, so both are one action. Nobody waits for space.
\* Ranks are arbitrary, so they cover priorities that age. Aging raises them all at the same rate, so the
\* order of two items is known once the later one is accepted.
EXTENDS Order

VARIABLE offer  \* What the item weighs that did not fit in this step, or 0. Kept only for NoNeedlessLoss.

dvars == <<rvars, offer>>

RECURSIVE Total(_)
Total(S) == IF S = {} THEN 0 ELSE LET n == CHOOSE m \in S : TRUE IN weight[n] + Total(S \ {n})

\* Whether an item that weighs w fits once all the victims have left.
MakesRoom(S, w) == /\ Len(buffer) - Cardinality(S) < MaxCount
                   /\ Total(Range(buffer)) - Total(S) + w <= MaxWeight

\* The k items that would leave last.
Last(k) == {buffer[i] : i \in (Len(buffer) - k + 1)..Len(buffer)}

\* Whether an item can make room for the incoming one, which is the newest.
Yields(m) == \/ rank[m] < rank[sent + 1]
             \/ Bug = "displaceTie" /\ rank[m] = rank[sent + 1]
             \/ Bug = "displaceHigher"

Suffices(k, w) == /\ \A m \in Last(k) : Yields(m)
                  /\ MakesRoom(Last(k), w)

\* Victims are handled oldest first.
Oldest(S) == SelectSeq([n \in 1..MaxItems |-> n], LAMBDA n : n \in S)

Discard(S) == discards' = IF Bug = "loseVictims" THEN discards ELSE discards \o Oldest(S)

Displace(w) ==
  /\ phase = "open"
  /\ ~Fits(w)
  /\ sent < MaxItems
  /\ sent' = sent + 1
  /\ offer' = w
  /\ IF Bug # "displaceNever" /\ \E k \in 1..Len(buffer) : Suffices(k, w)
     THEN LET fewest == CHOOSE k \in 1..Len(buffer) :
                          Suffices(k, w) /\ \A j \in 1..(k - 1) : ~Suffices(j, w)
              S == Last(IF Bug = "displaceMore" THEN Len(buffer) ELSE fewest) IN
          /\ buffer' = SelectSeq(Ranked(sent + 1), LAMBDA n : n \notin S)
          /\ weight' = [n \in 1..MaxItems |-> IF n = sent + 1 THEN w ELSE IF n \in S THEN 0 ELSE weight[n]]
          /\ Discard(S)
          /\ delivering' = TRUE
     ELSE LET S == IF Bug = "displacePartly" THEN {m \in Range(buffer) : Yields(m)} ELSE {} IN
          /\ buffer' = SelectSeq(buffer, LAMBDA n : n \notin S)
          /\ weight' = [n \in 1..MaxItems |-> IF n \in S THEN 0 ELSE weight[n]]
          /\ Discard(S \cup {sent + 1})
          /\ UNCHANGED delivering
  /\ UNCHANGED <<producers, need, consumers, st, got, overdue, taken, phase, handled>>

\* Discarded items are handled whether or not the queue is still open. After disposal, the waits end first.
HandleDiscard ==
  /\ discards # <<>>
  /\ phase = "disposed" => consumers = <<>>
  /\ handled' = Append(handled, Head(discards))
  /\ discards' = Tail(discards)
  /\ UNCHANGED <<supply, producers, need, consumers, st, got, overdue, delivering, taken, phase>>

Same == offer' = 0 /\ UNCHANGED rank

DNext == \/ /\ \/ \E t \in Tasks : Dequeue(t) \/ Join(t) \/ Resume(t) \/ Expire(t) \/ Interrupt(t)
               \/ \E w \in Weights : REnqueue(w)
               \/ Close \/ Dispose \/ HandleDiscard \/ RDeliver
            /\ Same
         \/ \E w \in Weights : Displace(w) /\ UNCHANGED rank

DFairness == /\ WF_dvars(RDeliver /\ Same) /\ WF_dvars(HandleDiscard /\ Same)
             /\ \A t \in Tasks : WF_dvars(Resume(t) /\ Same) /\ WF_dvars(Join(t) /\ Same)

DSpec == RInit /\ offer = 0 /\ [][DNext]_dvars /\ DFairness

-----------------------------------------------------------------------------
\* TypeOK, Bounded, Conservation, NoStrandedConsumer, InterruptionWins, ArrivalOrder, BestFirst, Progress
\* and Completion keep their meaning.

\* The items that an open queue gives up in this step, as it receives the newest one.
Overflowed == phase' = phase /\ Len(discards') > Len(discards)
Lost == {discards'[i] : i \in (Len(discards) + 1)..Len(discards')}
Newest == sent + 1

\* Either the incoming item is lost alone, or it replaces everything that is lost.
Atomic == [][Overflowed => /\ sent' = Newest
                           /\ Lost = {Newest} \/ (Newest \in Range(buffer') /\ Newest \notin Lost)]_rvars

\* Whatever is lost for an incoming item ranks below it and leaves after everything that stays.
LowestLeave ==
  [][Overflowed /\ Newest \notin Lost =>
       \A n \in Lost : /\ rank[n] < rank[Newest]
                       /\ \A m \in Range(buffer') : rank[m] > rank[n] \/ (rank[m] = rank[n] /\ m < n)]_rvars

\* Nothing is lost needlessly. The best of the lost items would not have fit as well, and an incoming item is
\* lost only if it would not fit in place of all that rank lower.
NoNeedlessLoss ==
  [][Overflowed =>
       IF Newest \in Lost
       THEN ~MakesRoom({m \in Range(buffer) : rank[m] < rank[Newest]}, offer')
       ELSE \E n \in Lost : /\ \A m \in Lost : rank[m] < rank[n] \/ (rank[m] = rank[n] /\ m >= n)
                            /\ ~MakesRoom(Lost \ {n}, offer')]_rvars
=============================================================================
