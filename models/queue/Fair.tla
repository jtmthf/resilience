-------------------------------- MODULE Fair --------------------------------
\* Weighted deficit round robin across the groups of a queue whose order has fairBy. The groups that have items
\* take turns. At the start of its turn a group gains credit equal to its share, and delivers items for as long as
\* it can pay for their weight. Rounds in which no group can pay are skipped in one step.
\* The model covers what the turns and credits depend on. A choice stands while the caller that receives the item
\* catches up with its deadline, whose listeners can use the queue or end the wait. Only a delivery then changes a
\* turn or a credit. Waits, closure and capacity are the same as in Fifo.tla and Schedule.tla and left out.
EXTENDS Integers, Sequences, FiniteSets

CONSTANTS
  Groups,
  Favored,    \* The groups whose share is 2. That of the others is 1.
  MaxItems,
  Weights,
  Holds,      \* Whether a custom scheduler can hold back the items of a group.
  Bug

Items == 1..MaxItems
None == [item |-> 0]
Share(g) == IF g \in Favored /\ Bug # "ignoreShare" THEN 2 ELSE 1
Promised(g) == IF g \in Favored THEN 2 ELSE 1
MaxWeight == CHOOSE w \in Weights : \A v \in Weights : v <= w

VARIABLES
  sent,     \* Items that the queue has accepted.
  weight,   \* Of each item, or 0 if it is not in the queue.
  items,    \* Of each group, in the order they will leave.
  held,     \* Groups whose scheduler selects none of their items.
  ring,     \* Groups in the order of their turns. The first has the current turn or, without one, the next.
  inTurn,   \* Whether the turn of the first group has begun.
  credit,
  choice,   \* The delivery in progress, or None.
  steady,   \* Groups that could deliver throughout the period being observed.
  received  \* The weight that each of those delivered in that period.

vars == <<sent, weight, items, held, ring, inTurn, credit, choice, steady, received>>
turns == <<ring, inTurn, credit>>

Range(s) == {s[i] : i \in DOMAIN s}
Without(s, x) == SelectSeq(s, LAMBDA y : y # x)
Eligible == {g \in Groups : items[g] # <<>>} \ held

Init ==
  /\ sent = 0 /\ weight = [n \in Items |-> 0]
  /\ items = [g \in Groups |-> <<>>] /\ held = {}
  /\ ring = <<>> /\ inTurn = FALSE /\ credit = [g \in Groups |-> 0]
  /\ choice = None
  /\ steady = {} /\ received = [g \in Groups |-> 0]

-----------------------------------------------------------------------------
\* An item can go ahead of others in its group, as one with a higher priority does.
Arrive(g, w, ahead) ==
  /\ sent < MaxItems
  /\ sent' = sent + 1
  /\ weight' = [weight EXCEPT ![sent + 1] = w]
  /\ items' = [items EXCEPT ![g] = IF ahead THEN <<sent + 1>> \o @ ELSE Append(@, sent + 1)]
  /\ ring' = IF g \in Range(ring) THEN ring ELSE Append(ring, g)
  /\ UNCHANGED <<held, inTurn, credit, choice, steady, received>>

\* Takes an item out. A group without items gives up its turn and its credit.
\* Later is the credit and Order the ring that the removal starts from, and turn whether the first group is in turn.
Remove(g, n, Order, turn, Later) ==
  /\ items' = [items EXCEPT ![g] = Without(@, n)]
  /\ weight' = [weight EXCEPT ![n] = 0]
  /\ IF items'[g] = <<>>
     THEN /\ ring' = IF Bug = "keepGroup" THEN Order ELSE Without(Order, g)
          /\ inTurn' = (turn /\ Order[1] # g)
          /\ credit' = IF Bug = "keepCredit" THEN Later ELSE [Later EXCEPT ![g] = 0]
     ELSE ring' = Order /\ inTurn' = turn /\ credit' = Later

\* An eviction, which is charged to nobody.
Evict(g, n) ==
  /\ n \in Range(items[g])
  /\ Remove(g, n, ring, inTurn, credit)
  /\ steady' = IF items'[g] = <<>> THEN steady \ {g} ELSE steady
  /\ UNCHANGED <<sent, held, choice, received>>

Hold(g) == /\ Holds /\ g \notin held
           /\ held' = held \cup {g} /\ steady' = steady \ {g}
           /\ UNCHANGED <<sent, weight, items, turns, choice, received>>

Release(g) == /\ g \in held
              /\ held' = held \ {g}
              /\ UNCHANGED <<sent, weight, items, turns, choice, steady, received>>

\* Starts to observe a new period, so that the bound is checked for every one.
Observe == /\ choice = None
           /\ steady' = Eligible /\ received' = [g \in Groups |-> 0]
           /\ UNCHANGED <<sent, weight, items, held, turns, choice>>

-----------------------------------------------------------------------------
\* The groups in the order in which their next turns begin.
Upcoming == IF inTurn THEN Tail(ring) \o <<Head(ring)>> ELSE ring

Cost(g) == weight[Head(items[g])]

\* How many turns have to begin before the group can pay, at least one.
Turns(g) == LET missing == Cost(g) - credit[g] IN
            IF missing <= Share(g) \/ Bug = "neverSave" THEN 1
            ELSE (missing + Share(g) - 1) \div Share(g)

Choose ==
  /\ choice = None
  /\ Eligible # {}
  /\ LET candidates == SelectSeq(Upcoming, LAMBDA g : g \in Eligible)
         best == CHOOSE i \in DOMAIN candidates :
                   /\ \A j \in DOMAIN candidates : Turns(candidates[i]) <= Turns(candidates[j])
                   /\ \A j \in 1..(i - 1) : Turns(candidates[i]) < Turns(candidates[j])
         g == IF inTurn /\ Head(ring) \in Eligible /\ Cost(Head(ring)) <= credit[Head(ring)]
              THEN Head(ring) ELSE candidates[best]
         stays == inTurn /\ g = Head(ring) /\ Cost(g) <= credit[g]
     IN choice' = [item |-> Head(items[g]), group |-> g, turns |-> IF stays THEN 0 ELSE Turns(g),
                   candidates |-> Eligible]
  /\ credit' = IF Bug = "chargeChoice"
               THEN [credit EXCEPT ![choice'.group] = @ + choice'.turns * Share(choice'.group) - weight[choice'.item]]
               ELSE credit
  /\ UNCHANGED <<sent, weight, items, held, ring, inTurn, steady, received>>

\* The caller was interrupted, the item left, or a call made meanwhile received an item first.
Abandon == /\ choice # None
           /\ choice' = None
           /\ UNCHANGED <<sent, weight, items, held, turns, steady, received>>

Deliver ==
  /\ choice # None
  /\ LET g == choice.group
         n == choice.item
         order == IF choice.turns = 0 THEN ring ELSE Upcoming
         at == CHOOSE i \in DOMAIN order : order[i] = g
         begun(h) == LET i == CHOOSE i \in DOMAIN order : order[i] = h IN
                     IF h \notin Range(order) \/ choice.turns = 0 THEN 0
                     ELSE IF h \notin choice.candidates /\ Bug # "creditHeld" THEN 0
                     ELSE IF i <= at THEN choice.turns ELSE choice.turns - 1
         \* A group that was held back in its turn loses what is left of it.
         kept(h) == IF choice.turns > 0 /\ inTurn /\ h = Head(ring) /\ h \notin choice.candidates
                       /\ Bug # "keepTurn" THEN 0 ELSE credit[h]
         cost == IF Bug = "countItems" THEN 1 ELSE weight[n]
         later == [h \in Groups |-> kept(h) + begun(h) * Share(h) - IF h = g THEN cost ELSE 0]
     IN /\ g \in Range(ring) /\ n \in Range(items[g])
        /\ Remove(g, n, SubSeq(order, at, Len(order)) \o SubSeq(order, 1, at - 1), TRUE,
                  IF Bug = "chargeChoice" THEN credit ELSE later)
        /\ received' = [received EXCEPT ![g] = IF g \in steady THEN @ + weight[n] ELSE @]
        /\ steady' = IF items'[g] = <<>> THEN steady \ {g} ELSE steady
  /\ choice' = None
  /\ UNCHANGED <<sent, held>>

Next == \/ \E g \in Groups : \/ \E w \in Weights, ahead \in BOOLEAN : Arrive(g, w, ahead)
                             \/ \E n \in Items : Evict(g, n)
                             \/ Hold(g) \/ Release(g)
        \/ Observe \/ Choose \/ Abandon \/ Deliver

\* Callers that keep coming are not always interrupted, a choice ends if its item left, and no group is held back
\* forever.
Fairness == /\ SF_vars(Choose) /\ SF_vars(Deliver)
            /\ WF_vars(Abandon /\ choice.item \notin Range(items[choice.group]))
            /\ \A g \in Groups : WF_vars(Release(g))

Spec == Init /\ [][Next]_vars /\ Fairness

-----------------------------------------------------------------------------
\* Every group with items has one place in the ring, and no other group has any.
OnlyActiveGroups == /\ Range(ring) = {g \in Groups : items[g] # <<>>}
                    /\ Cardinality(Range(ring)) = Len(ring)
                    /\ (inTurn => ring # <<>>)

\* A group starts without credit after it had no items.
NoIdleCredit == \A g \in Groups : items[g] = <<>> => credit[g] = 0

\* No group delivers what it cannot pay for. Between its turns, a group saves less than its heaviest item weighs.
\* During one, it has at most its share in addition.
CreditBound ==
  \A g \in Groups :
    /\ credit[g] >= 0
    /\ credit[g] < MaxWeight + IF inTurn /\ g = Head(ring) THEN Share(g) ELSE 0

\* While two groups can both deliver, what they receive in proportion to their shares differs by at most one turn
\* and what each can have saved for its heaviest item, however light the items of one are.
FairShare ==
  \A g, h \in steady :
    received[g] * Promised(h) - received[h] * Promised(g)
      <= Promised(g) * Promised(h) + (MaxWeight - 1) * (Promised(g) + Promised(h))

\* Only a delivery moves a turn or grants credit.
OnlyDeliveriesCharge ==
  [][\A g \in Groups : credit'[g] # credit[g] => (choice # None /\ choice' = None) \/ credit'[g] = 0]_vars

\* Every item leaves, however heavy it is.
Progress == \A g \in Groups : items[g] # <<>> ~> items[g] = <<>>
=============================================================================
