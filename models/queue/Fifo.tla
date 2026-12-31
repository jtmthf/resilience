------------------------------- MODULE Fifo -------------------------------
\* FIFO queue. Producers hand items to consumers, through a buffer when nobody waits.
\* An enqueued item is buffered first and one delivery loop then moves items to waiting consumers.
\* Finding an overdue deadline runs abort listeners, which can use the queue before the loop continues.
\* So each iteration of the loop is one action, and other calls interleave only between actions.
\* Count and weight bound the buffer. Producers whose item does not fit wait in arrival order, and the same
\* loop accepts them as space returns.
\* Closing refuses new items and ends waits once the buffer is empty. Disposal also discards the buffer.
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
  Tasks,     \* Consumers. Each has at most one dequeue at a time.
  Producers, \* Producers that can wait. Each has at most one enqueue at a time.
  MaxItems,  \* How many items the queue accepts. Items are numbered in the order they are accepted.
  Weights,   \* What an item can weigh. No weight exceeds MaxWeight, because such an item is refused at once.
  MaxCount,  \* The most items that the queue can own.
  MaxWeight, \* The most that those items can weigh together.
  MaxWaitingProducers,
  MaxWaitingConsumers,
  Bug        \* "none", or the rule to break. See the uses below.

VARIABLES
  sent,        \* How many items have been accepted.
  buffer,      \* Items that the queue owns, oldest first.
  weight,      \* What each buffered item weighs, or 0 for other items.
  producers,   \* Waiting producers in arrival order.
  need,        \* What the item of a joining or waiting producer weighs, or 0.
  consumers,   \* Waiting tasks in arrival order.
  st,          \* Each caller's progress through a dequeue or enqueue.
  got,         \* The item that a fulfilled task owns, or 0.
  overdue,     \* Waiting callers whose deadline has passed but whose timer is late.
  delivering,  \* Whether the delivery loop is running. Nested calls leave their work to it.
  taken,       \* History: every item handed to a consumer, in order.
  phase,       \* Whether the queue is open, closed or disposed.
  discards,    \* Items that disposal removed and whose discard handling has yet to run, oldest first.
  handled      \* History: every item handed to discard handling, in order.

vars == <<sent, buffer, weight, producers, need, consumers, st, got, overdue, delivering, taken,
          phase, discards, handled>>
supply == <<sent, buffer, weight>>
ending == <<phase, discards, handled>>

\* idle -> joining -> waiting -> fulfilled or refused -> idle
\* "joining" means that the task found no item and is subscribing to its interruption sources.
\* Subscribing reads the caller's clock, which can use the queue before the task has joined.
\* An enqueue does the same if its item does not fit, or if other producers wait.
\* "fulfilled" means that the promise has resolved but the caller has yet to resume.
\* "refused" means that closure ended the wait.
States == {"idle", "joining", "waiting", "fulfilled", "refused"}

Callers == Tasks \cup Producers

Range(q) == {q[i] : i \in DOMAIN q}
Without(q, t) == SelectSeq(q, LAMBDA u : u # t)

Init == /\ sent = 0
        /\ buffer = <<>>
        /\ weight = [n \in 1..MaxItems |-> 0]
        /\ producers = <<>>
        /\ need = [p \in Producers |-> 0]
        /\ consumers = <<>>
        /\ st = [t \in Callers |-> "idle"]
        /\ got = [t \in Tasks |-> 0]
        /\ overdue = {}
        /\ delivering = FALSE
        /\ taken = <<>>
        /\ phase = "open"
        /\ discards = <<>>
        /\ handled = <<>>

-----------------------------------------------------------------------------
RECURSIVE Sum(_, _)
Sum(f, n) == IF n = 0 THEN 0 ELSE f[n] + Sum(f, n - 1)

Fits(w) == /\ Len(buffer) < MaxCount \/ Bug = "ignoreCount"
           /\ Sum(weight, MaxItems) + w <= MaxWeight \/ Bug = "ignoreWeight"

\* Take ownership of an item that weighs w.
Accept(w) == /\ sent < MaxItems
             /\ sent' = sent + 1
             /\ buffer' = IF Bug = "newestItem" THEN <<sent + 1>> \o buffer ELSE Append(buffer, sent + 1)
             /\ weight' = [weight EXCEPT ![sent + 1] = w]

\* An item that fits is accepted at once unless others wait. The queue then owns it, so a producer is
\* never interrupted halfway. An immediate enqueue either does this or changes nothing.
Enqueue(w) == /\ phase = "open" \/ Bug = "acceptClosed"
              /\ producers = <<>> \/ Bug = "bargeProducer"
              /\ Fits(w)
              /\ Accept(w)
              /\ delivering' = TRUE
              /\ UNCHANGED <<producers, need, consumers, st, got, overdue, taken, ending>>

\* Otherwise the producer prepares to join the others. One too many is refused, which changes nothing.
Offer(p, w) == /\ st[p] = "idle"
               /\ phase = "open"
               /\ producers # <<>> \/ ~Fits(w)
               /\ Len(producers) < MaxWaitingProducers
               /\ st' = [st EXCEPT ![p] = "joining"]
               /\ need' = [need EXCEPT ![p] = w]
               /\ UNCHANGED <<supply, producers, consumers, got, overdue, delivering, taken, ending>>

\* Join the producers and start the loop, because space can have returned meanwhile. The limit is checked
\* again, because others can have joined, and so is closure. Either refuses the producer.
JoinProducer(p) ==
  /\ st[p] = "joining"
  /\ IF phase = "open" /\ (Len(producers) < MaxWaitingProducers \/ Bug = "joinBlindly")
     THEN /\ producers' = Append(producers, p)
          /\ st' = [st EXCEPT ![p] = "waiting"]
          /\ delivering' = (delivering \/ Bug # "joinProducerQuietly")
          /\ UNCHANGED need
     ELSE /\ st' = [st EXCEPT ![p] = "idle"]
          /\ need' = [need EXCEPT ![p] = 0]
          /\ UNCHANGED <<producers, delivering>>
  /\ UNCHANGED <<supply, consumers, got, overdue, taken, ending>>

\* Give the oldest item to a task. Ownership moves in this one step.
Transfer(t) == /\ buffer' = IF Bug = "keepItem" THEN buffer ELSE Tail(buffer)
               /\ weight' = [weight EXCEPT ![Head(buffer)] = 0]
               /\ taken' = Append(taken, Head(buffer))
               /\ got' = [got EXCEPT ![t] = Head(buffer)]
               /\ st' = [st EXCEPT ![t] = "fulfilled"]

\* Take a buffered item at once unless others wait, and offer its space to waiting producers.
\* Otherwise prepare to join the consumers, unless too many wait.
\* An immediate dequeue either takes this first branch or changes nothing.
\* A dequeue that finds the queue closed and empty is refused at once, which changes nothing either.
Dequeue(t) == /\ st[t] = "idle"
              /\ phase = "open" \/ buffer # <<>>
              /\ IF buffer # <<>> /\ (consumers = <<>> \/ Bug = "barge")
                 THEN /\ Transfer(t)
                      /\ delivering' = (delivering \/ (producers # <<>> /\ Bug # "takeQuietly"))
                      /\ UNCHANGED consumers
                 ELSE /\ Len(consumers) < MaxWaitingConsumers
                      /\ st' = [st EXCEPT ![t] = "joining"]
                      /\ UNCHANGED <<consumers, buffer, weight, taken, got, delivering>>
              /\ UNCHANGED <<sent, producers, need, overdue, ending>>

\* Join the consumers and start the loop, because an item or closure can have arrived meanwhile.
\* One too many is refused.
Join(t) == /\ st[t] = "joining"
           /\ IF Len(consumers) < MaxWaitingConsumers \/ Bug = "joinBlindly"
              THEN /\ consumers' = Append(consumers, t)
                   /\ st' = [st EXCEPT ![t] = "waiting"]
                   /\ delivering' = (delivering \/ Bug # "joinQuietly")
              ELSE /\ st' = [st EXCEPT ![t] = "idle"]
                   /\ UNCHANGED <<consumers, delivering>>
           /\ UNCHANGED <<supply, producers, need, got, overdue, taken, ending>>

Resume(c) == /\ st[c] \in {"fulfilled", "refused"}
             /\ st' = [st EXCEPT ![c] = "idle"]
             /\ got' = [t \in Tasks |-> IF t = c THEN 0 ELSE got[t]]
             /\ UNCHANGED <<supply, producers, need, consumers, overdue, delivering, taken, ending>>

Expire(c) == /\ st[c] = "waiting" /\ c \notin overdue
             /\ overdue' = overdue \cup {c}
             /\ UNCHANGED <<supply, producers, need, consumers, st, got, delivering, taken, ending>>

\* Remove a caller that was interrupted. A producer keeps its item.
Leave(c) == /\ consumers' = Without(consumers, c)
            /\ producers' = Without(producers, c)
            /\ need' = [p \in Producers |-> IF p = c THEN 0 ELSE need[p]]
            /\ st' = [st EXCEPT ![c] = "idle"]
            /\ overdue' = overdue \ {c}

\* Leaving an iterator interrupts the dequeues that it has pending.
\* A producer that leaves starts the loop, because the next item can be lighter.
\* Interrupting a fulfilled caller changes nothing, so it needs no action.
Interrupt(c) ==
  \/ /\ st[c] \in {"joining", "waiting"}
     /\ Leave(c)
     /\ delivering' = (delivering \/ (c \in Range(producers) /\ Bug # "leaveQuietly"))
     /\ UNCHANGED <<supply, got, taken, ending>>
  \/ /\ c \in Tasks /\ st[c] = "fulfilled" /\ Bug = "restoreItem"
     /\ st' = [st EXCEPT ![c] = "idle"]
     /\ got' = [got EXCEPT ![c] = 0]
     /\ buffer' = <<got[c]>> \o buffer
     /\ delivering' = TRUE
     /\ UNCHANGED <<sent, weight, producers, need, consumers, overdue, taken, ending>>

\* End the remaining waits of these callers together.
Refuse(waiting) == st' = [c \in Callers |-> IF c \in waiting THEN "refused" ELSE st[c]]

RefuseConsumers == /\ consumers' = <<>>
                   /\ Refuse(Range(consumers))
                   /\ overdue' = overdue \ Range(consumers)
                   /\ UNCHANGED <<producers, need>>

\* Their items were never accepted, so the producers keep them.
RefuseProducers == /\ producers' = <<>>
                   /\ need' = [p \in Producers |-> IF p \in Range(producers) THEN 0 ELSE need[p]]
                   /\ Refuse(Range(producers))
                   /\ overdue' = overdue \ Range(producers)
                   /\ UNCHANGED consumers

\* Refuse new items. The buffer can still be drained. Repeated calls change nothing.
Close == /\ phase = "open"
         /\ phase' = "closed"
         /\ IF Bug = "refuseBuffered" THEN RefuseConsumers
            ELSE UNCHANGED <<producers, need, consumers, st, overdue>>
         /\ delivering' = (delivering \/ Bug # "closeQuietly")
         /\ UNCHANGED <<supply, got, taken, discards, handled>>

\* Take every buffered item out in one step. Repeated calls change nothing, and neither does
\* disposing a closed queue whose buffer is empty.
Dispose == /\ phase = "open" \/ (phase = "closed" /\ buffer # <<>>)
           /\ phase' = "disposed"
           /\ discards' = IF Bug = "loseDiscards" THEN <<>> ELSE discards \o buffer
           /\ buffer' = IF Bug = "keepDiscards" THEN buffer ELSE <<>>
           /\ weight' = [n \in 1..MaxItems |-> 0]
           /\ delivering' = TRUE
           /\ UNCHANGED <<sent, producers, need, consumers, st, got, overdue, taken, handled>>

\* Discard handling runs once per item, after the waits have ended. It can use the queue, and
\* its failure changes nothing.
Handle == /\ discards # <<>>
          /\ (consumers = <<>> /\ producers = <<>>) \/ Bug = "handleEarly"
          /\ handled' = Append(handled, Head(discards))
          /\ discards' = IF Bug = "handleTwice" /\ Head(discards) \notin Range(handled)
                         THEN discards ELSE Tail(discards)
          /\ UNCHANGED <<supply, producers, need, consumers, st, got, overdue, delivering, taken, phase>>

\* Interruptions that came first are applied one by one, then the other waits end together.
EndProducers == /\ IF overdue \cap Range(producers) # {}
                   THEN \E p \in overdue \cap Range(producers) : Leave(p)
                   ELSE RefuseProducers
                /\ UNCHANGED <<supply, got, taken, delivering>>

EndConsumers == /\ IF overdue \cap Range(consumers) # {} /\ Bug # "refuseOverdue"
                   THEN \E t \in overdue \cap Range(consumers) : Leave(t)
                   ELSE RefuseConsumers
                /\ UNCHANGED <<supply, got, taken, delivering>>

Serve ==
  LET t == IF Bug = "newestConsumer" THEN consumers[Len(consumers)] ELSE Head(consumers) IN
  IF t \in overdue /\ Bug # "ignoreOverdue"
  THEN \* The interruption came first, so the item stays for the next consumer.
       /\ Leave(t)
       /\ buffer' = IF Bug = "loseItem" THEN Tail(buffer) ELSE buffer
       /\ delivering' = (Bug # "strandNext")
       /\ UNCHANGED <<sent, weight, got, taken>>
  ELSE /\ Transfer(t)
       /\ consumers' = Without(consumers, t)
       /\ overdue' = overdue \ {t}
       /\ UNCHANGED <<sent, producers, need, delivering>>

\* The producer whose turn it is. Those behind a heavy item wait, even if theirs would fit.
Admissible == {i \in DOMAIN producers : Fits(need[producers[i]]) /\ (i = 1 \/ Bug = "passHeavy")}

Admit ==
  \E i \in Admissible :
    LET p == producers[i] IN
    /\ IF p \in overdue /\ Bug # "ignoreOverdueProducer"
       THEN \* The interruption came first, so the producer keeps its item.
            /\ Leave(p)
            /\ IF Bug = "acceptInterrupted" THEN Accept(need[p]) ELSE UNCHANGED supply
       ELSE /\ Accept(need[p])
            /\ producers' = Without(producers, p)
            /\ need' = [need EXCEPT ![p] = 0]
            /\ st' = [st EXCEPT ![p] = "fulfilled"]
            /\ overdue' = overdue \ {p}
            /\ UNCHANGED consumers
    /\ UNCHANGED <<got, taken, delivering>>

\* One iteration of the delivery loop.
Deliver ==
  /\ delivering
  /\ UNCHANGED ending
  /\ IF phase # "open" /\ producers # <<>> /\ Bug # "admitClosed" THEN EndProducers
     ELSE IF consumers # <<>> /\ buffer # <<>> THEN Serve
     ELSE IF consumers # <<>> /\ phase # "open" THEN EndConsumers
     ELSE IF Admissible # {} THEN Admit
     ELSE /\ delivering' = FALSE
          /\ UNCHANGED <<supply, producers, need, consumers, st, got, overdue, taken>>

Next == \/ \E t \in Tasks : Dequeue(t) \/ Join(t)
        \/ \E p \in Producers : JoinProducer(p) \/ \E w \in Weights : Offer(p, w)
        \/ \E c \in Callers : Resume(c) \/ Expire(c) \/ Interrupt(c)
        \/ \E w \in Weights : Enqueue(w)
        \/ Close \/ Dispose \/ Handle \/ Deliver

\* The host keeps running microtasks and abort listeners return, so the delivery loop advances.
\* Nothing obliges a caller to enqueue, dequeue, close or dispose, or a wait to be interrupted.
Fairness == /\ WF_vars(Deliver) /\ WF_vars(Handle)
            /\ \A c \in Callers : WF_vars(Resume(c))
            /\ \A t \in Tasks : WF_vars(Join(t))
            /\ \A p \in Producers : WF_vars(JoinProducer(p))

Spec == Init /\ [][Next]_vars /\ Fairness

-----------------------------------------------------------------------------
\* Safety

TypeOK == /\ sent \in 0..MaxItems
          /\ Range(buffer) \subseteq 1..MaxItems
          /\ Range(taken) \subseteq 1..MaxItems
          /\ weight \in [1..MaxItems -> 0..MaxWeight]
          /\ need \in [Producers -> 0..MaxWeight]
          /\ \A p \in Producers : (need[p] # 0) <=> (st[p] \in {"joining", "waiting"})
          /\ Range(producers) = {p \in Producers : st[p] = "waiting"}
          /\ Len(producers) = Cardinality(Range(producers))
          /\ st \in [Callers -> States]
          /\ got \in [Tasks -> 0..MaxItems]
          /\ \A t \in Tasks : (got[t] # 0) <=> (st[t] = "fulfilled")
          /\ Range(consumers) = {t \in Tasks : st[t] = "waiting"}
          /\ Len(consumers) = Cardinality(Range(consumers))
          /\ overdue \subseteq Range(consumers) \cup Range(producers)
          /\ delivering \in BOOLEAN
          /\ phase \in {"open", "closed", "disposed"}
          /\ Range(discards) \cup Range(handled) \subseteq 1..MaxItems

\* The queue never owns more than its capacity, and no more callers wait than allowed.
Bounded == /\ Len(buffer) <= MaxCount
           /\ Sum(weight, MaxItems) <= MaxWeight
           /\ Len(producers) <= MaxWaitingProducers
           /\ Len(consumers) <= MaxWaitingConsumers

\* Every accepted item is buffered, was handed over or was discarded, and only once.
Conservation ==
  /\ Len(taken) + Len(buffer) + Len(discards) + Len(handled) = sent
  /\ Range(taken) \cup Range(buffer) \cup Range(discards) \cup Range(handled) = 1..sent

\* Items leave in the order they were accepted, also when they are discarded.
ItemOrder == LET all == taken \o handled \o discards \o buffer IN
             \A i, j \in DOMAIN all : i < j => all[i] <= all[j]

\* Outside the delivery loop, nobody waits while an item is buffered or the queue is closed.
NoStrandedConsumer == delivering \/ consumers = <<>> \/ (buffer = <<>> /\ phase = "open")

\* Outside the delivery loop, the first producer waits only while its item does not fit an open queue.
NoStrandedProducer ==
  delivering \/ producers = <<>> \/ (phase = "open" /\ ~Fits(need[Head(producers)]))

\* Closed queues accept nothing.
IntakeEnds == [][phase # "open" => sent' = sent]_vars

Served == {t \in Callers : st[t] # "fulfilled" /\ st'[t] = "fulfilled"}

Refused == {t \in Callers : st[t] # "refused" /\ st'[t] = "refused"}

\* An interruption that comes before the transfer or refusal wins, even if its timer is late.
InterruptionWins == [][(Served \cup Refused) \cap overdue = {}]_vars

\* Waits are refused only once nothing is left to deliver.
Exhaustion == [][Refused \cap Tasks # {} => phase # "open" /\ buffer = <<>>]_vars

\* Discard handling sees a disposed queue without items or waits.
HandledAfterCommit ==
  [][handled' # handled => phase = "disposed" /\ buffer = <<>> /\ consumers = <<>> /\ producers = <<>>]_vars

\* A consumer is served only once everyone who arrived earlier has left the queue.
ArrivalOrder ==
  [][\A i \in DOMAIN consumers : \A t \in Served \cap Tasks :
       (\A j \in 1..i : consumers[j] # t) => st'[consumers[i]] # "waiting"]_vars

\* An item is accepted only once every producer that arrived earlier has left the queue.
ProducerOrder ==
  [][sent' # sent => \A i \in DOMAIN producers :
       (\A j \in 1..i : producers[j] \notin Served) => st'[producers[i]] # "waiting"]_vars

\* A waiting producer gives up its item exactly when the queue accepts it.
ProducerOwnership ==
  [][producers # <<>> => Cardinality(Served \cap Producers) = sent' - sent]_vars

\* Liveness

\* While items are buffered, every wait ends, even if new consumers keep arriving and expiring.
Progress == \A t \in Tasks :
  (buffer # <<>> /\ st[t] = "waiting") ~> (buffer = <<>> \/ st[t] # "waiting")

\* Closing ends every wait and disposal hands every remaining item to discard handling.
Completion == /\ \A t \in Callers : (phase # "open" /\ st[t] = "waiting") ~> (st[t] # "waiting")
              /\ (discards # <<>>) ~> (discards = <<>>)
=============================================================================
