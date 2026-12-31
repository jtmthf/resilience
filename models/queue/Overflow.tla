----------------------------- MODULE Overflow -----------------------------
\* Overflow strategies for the queue in Fifo.tla. An incoming item that would have to wait can instead be
\* discarded, or replace buffered items. Refusing it changes nothing, and waiting is Offer in Fifo.tla.
\* A built-in strategy decides and commits in one action. A custom one is application code, so its decision
\* and the commit are separate actions. The implementation refuses calls while the strategy runs, but checks
\* for interruption afterwards, which can run listeners that use the queue. The model allows any other action
\* in between, so the commit has to validate the decision against the queue as it then is.
EXTENDS Fifo

VARIABLE
  plan  \* A decision that has yet to be committed: the victims, the weight of the incoming item, whether
        \* its producer was interrupted meanwhile.

ovars == <<vars, plan>>

NoPlan == [victims |-> {}, weight |-> 0, interrupted |-> FALSE]

OInit == Init /\ plan = NoPlan

Overflows(w) == phase = "open" /\ (producers # <<>> \/ ~Fits(w))

RECURSIVE Total(_)
Total(S) == IF S = {} THEN 0 ELSE LET n == CHOOSE m \in S : TRUE IN weight[n] + Total(S \ {n})

\* Whether an item that weighs w fits once all the victims have left.
MakesRoom(S, w) == /\ Len(buffer) - Cardinality(S) < MaxCount
                   /\ Total(Range(buffer)) - Total(S) + w <= MaxWeight

\* Remove the victims and accept the incoming item in one step. Both kinds of item stay in order.
Replace(S, w) ==
  /\ sent < MaxItems
  /\ sent' = sent + 1
  /\ buffer' = Append(SelectSeq(buffer, LAMBDA n : n \notin S), sent + 1)
  /\ weight' = [n \in 1..MaxItems |-> IF n = sent + 1 THEN w ELSE IF n \in S THEN 0 ELSE weight[n]]
  /\ discards' = IF Bug = "loseVictims" THEN discards
                 ELSE discards \o SelectSeq(buffer, LAMBDA n : n \in S)
  /\ delivering' = (delivering \/ Bug # "evictQuietly")
  /\ UNCHANGED <<producers, need, consumers, st, got, overdue, taken, phase, handled>>

\* The queue takes the item only to pass it to discard handling.
DiscardIncoming(w) == /\ Overflows(w)
                      /\ sent < MaxItems
                      /\ sent' = sent + 1
                      /\ discards' = IF Bug = "loseIncoming" THEN discards ELSE Append(discards, sent + 1)
                      /\ UNCHANGED <<buffer, weight, producers, need, consumers, st, got, overdue,
                                     delivering, taken, phase, handled, plan>>

\* As many of the oldest items as it takes to make room, and no more.
EvictOldest(w) == /\ Overflows(w)
                  /\ \E k \in 1..Len(buffer) :
                       /\ MakesRoom({buffer[i] : i \in 1..k}, w)
                       /\ \A j \in 1..(k - 1) : ~MakesRoom({buffer[i] : i \in 1..j}, w)
                       /\ Replace({buffer[i] : i \in 1..k}, w)
                  /\ UNCHANGED plan

\* A custom strategy nominates any victims, whether or not they make enough room.
Nominate(w) == /\ plan = NoPlan
               /\ Overflows(w)
               /\ \E S \in SUBSET Range(buffer) \ {{}} :
                    plan' = [victims |-> S, weight |-> w, interrupted |-> FALSE]
               /\ UNCHANGED vars

InterruptPlan == /\ plan # NoPlan
                 /\ plan' = [plan EXCEPT !.interrupted = TRUE]
                 /\ UNCHANGED vars

Valid == /\ phase = "open" \/ Bug = "commitClosed"
         /\ plan.victims \subseteq Range(buffer) \/ Bug = "evictTwice"
         /\ MakesRoom(plan.victims, plan.weight) \/ Bug = "commitTight"

\* An invalid decision, closure or interruption fails the call and changes nothing.
Commit == /\ plan # NoPlan
          /\ plan' = NoPlan
          /\ IF plan.interrupted /\ Bug # "commitInterrupted" THEN UNCHANGED vars
             ELSE IF Valid THEN Replace(plan.victims, plan.weight)
             ELSE IF Bug = "evictPartly" /\ phase = "open"
             THEN \* Remove the victims before finding out that the item still does not fit.
                  LET S == plan.victims \cap Range(buffer) IN
                  /\ buffer' = SelectSeq(buffer, LAMBDA n : n \notin S)
                  /\ weight' = [n \in 1..MaxItems |-> IF n \in S THEN 0 ELSE weight[n]]
                  /\ discards' = discards \o SelectSeq(buffer, LAMBDA n : n \in S)
                  /\ delivering' = TRUE
                  /\ UNCHANGED <<sent, producers, need, consumers, st, got, overdue, taken, phase, handled>>
             ELSE UNCHANGED vars

\* Evicted items are handled whether or not the queue is still open. After disposal, the waits end first.
HandleDiscard ==
  /\ discards # <<>>
  /\ phase = "disposed" => consumers = <<>> /\ producers = <<>>
  /\ handled' = Append(handled, Head(discards))
  /\ discards' = Tail(discards)
  /\ UNCHANGED <<supply, producers, need, consumers, st, got, overdue, delivering, taken, phase, plan>>

\* As in Fifo.tla, except that an accepted item can be evicted while the loop checks a deadline. The
\* implementation then starts the turn over, which the model covers because each turn is one action.
ONext == \/ /\ \/ \E t \in Tasks : Dequeue(t) \/ Join(t)
               \/ \E p \in Producers : JoinProducer(p) \/ \E w \in Weights : Offer(p, w)
               \/ \E c \in Callers : Resume(c) \/ Expire(c) \/ Interrupt(c)
               \/ \E w \in Weights : Enqueue(w)
               \/ Close \/ Dispose \/ Deliver
            /\ UNCHANGED plan
         \/ \E w \in Weights : DiscardIncoming(w) \/ EvictOldest(w) \/ Nominate(w)
         \/ InterruptPlan \/ Commit \/ HandleDiscard

\* A strategy returns, so its decision is committed.
OFairness == /\ WF_ovars(Deliver /\ UNCHANGED plan) /\ WF_ovars(HandleDiscard) /\ WF_ovars(Commit)
             /\ \A c \in Callers : WF_ovars(Resume(c) /\ UNCHANGED plan)
             /\ \A t \in Tasks : WF_ovars(Join(t) /\ UNCHANGED plan)
             /\ \A p \in Producers : WF_ovars(JoinProducer(p) /\ UNCHANGED plan)

OSpec == OInit /\ [][ONext]_ovars /\ OFairness

-----------------------------------------------------------------------------
\* TypeOK, Bounded, Conservation, NoStrandedConsumer, NoStrandedProducer, InterruptionWins, ArrivalOrder
\* and Completion keep their meaning. An eviction changes what the others promise.

\* Items that reach a consumer do so in the order they were accepted.
DeliveryOrder == LET all == taken \o buffer IN
                 \A i, j \in DOMAIN all : i < j => all[i] < all[j]

\* Without disposal, items leave the queue only for a consumer or to make room for one that is accepted.
Evicts == phase' = phase /\ Len(discards') > Len(discards)
ReplacedTogether == [][Evicts => sent' = sent + 1]_ovars

\* Only an eviction lets an incoming item pass waiting producers, and those keep their order.
WaiterOrder ==
  [][/\ \A i \in DOMAIN producers : producers[i] \in Served =>
          \A j \in 1..(i - 1) : st'[producers[j]] # "waiting"
     /\ (sent' # sent /\ ~Evicts /\ producers # <<>>) => Served \cap Producers # {}]_ovars

\* A caller that was interrupted before the commit keeps its item.
InterruptedKeeps == [][(plan # NoPlan /\ plan.interrupted /\ plan' = NoPlan) => sent' = sent]_ovars

\* A closed queue accepts nothing, whatever a strategy decided before.
ClosedAcceptsNothing == [][phase # "open" => sent' = sent]_ovars
=============================================================================
