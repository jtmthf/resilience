------------------------------- MODULE Fifo -------------------------------
\* FIFO queue. Producers hand items to consumers, through a buffer when nobody waits.
\* An enqueued item is buffered first and one delivery loop then moves items to waiting consumers.
\* Finding an overdue deadline runs abort listeners, which can use the queue before the loop continues.
\* So each iteration of the loop is one action, and other calls interleave only between actions.
\* Closing refuses new items and ends waits once the buffer is empty. Disposal also discards the buffer.
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
  Tasks,     \* Consumers. Each has at most one dequeue at a time.
  MaxItems,  \* How many items producers enqueue. Items are numbered in the order they are accepted.
  Bug        \* "none", or the rule to break. See the uses below.

VARIABLES
  sent,        \* How many items have been accepted.
  buffer,      \* Items that the queue owns, oldest first.
  consumers,   \* Waiting tasks in arrival order.
  st,          \* Each task's progress through a dequeue.
  got,         \* The item that a fulfilled task owns, or 0.
  overdue,     \* Waiting tasks whose deadline has passed but whose timer is late.
  delivering,  \* Whether the delivery loop is running. Nested calls leave their work to it.
  taken,       \* History: every item handed to a consumer, in order.
  phase,       \* Whether the queue is open, closed or disposed.
  discards,    \* Items that disposal removed and whose discard handling has yet to run, oldest first.
  handled      \* History: every item handed to discard handling, in order.

vars == <<sent, buffer, consumers, st, got, overdue, delivering, taken, phase, discards, handled>>
ending == <<phase, discards, handled>>

\* idle -> joining -> waiting -> fulfilled or refused -> idle
\* "joining" means that the task found no item and is subscribing to its interruption sources.
\* Subscribing reads the caller's clock, which can use the queue before the task has joined.
\* "fulfilled" means that the promise has resolved but the caller has yet to resume.
\* "refused" means that closure ended the wait.
States == {"idle", "joining", "waiting", "fulfilled", "refused"}

Range(q) == {q[i] : i \in DOMAIN q}
Without(q, t) == SelectSeq(q, LAMBDA u : u # t)

Init == /\ sent = 0
        /\ buffer = <<>>
        /\ consumers = <<>>
        /\ st = [t \in Tasks |-> "idle"]
        /\ got = [t \in Tasks |-> 0]
        /\ overdue = {}
        /\ delivering = FALSE
        /\ taken = <<>>
        /\ phase = "open"
        /\ discards = <<>>
        /\ handled = <<>>

-----------------------------------------------------------------------------
\* The queue owns the item at once, so a producer is never interrupted halfway.
Enqueue == /\ sent < MaxItems
           /\ phase = "open" \/ Bug = "acceptClosed"
           /\ sent' = sent + 1
           /\ buffer' = IF Bug = "newestItem" THEN <<sent + 1>> \o buffer ELSE Append(buffer, sent + 1)
           /\ delivering' = TRUE
           /\ UNCHANGED <<consumers, st, got, overdue, taken, ending>>

\* Give the oldest item to a task. Ownership moves in this one step.
Transfer(t) == /\ buffer' = IF Bug = "keepItem" THEN buffer ELSE Tail(buffer)
               /\ taken' = Append(taken, Head(buffer))
               /\ got' = [got EXCEPT ![t] = Head(buffer)]
               /\ st' = [st EXCEPT ![t] = "fulfilled"]

\* Take a buffered item at once unless others wait. Otherwise prepare to join them.
\* An immediate dequeue either takes this first branch or changes nothing.
\* A dequeue that finds the queue closed and empty is refused at once, which changes nothing either.
Dequeue(t) == /\ st[t] = "idle"
              /\ phase = "open" \/ buffer # <<>>
              /\ IF buffer # <<>> /\ (consumers = <<>> \/ Bug = "barge")
                 THEN /\ Transfer(t)
                      /\ UNCHANGED consumers
                 ELSE /\ st' = [st EXCEPT ![t] = "joining"]
                      /\ UNCHANGED <<consumers, buffer, taken, got>>
              /\ UNCHANGED <<sent, overdue, delivering, ending>>

\* Join the consumers and start the loop, because an item or closure can have arrived meanwhile.
Join(t) == /\ st[t] = "joining"
           /\ consumers' = Append(consumers, t)
           /\ st' = [st EXCEPT ![t] = "waiting"]
           /\ delivering' = (delivering \/ Bug # "joinQuietly")
           /\ UNCHANGED <<sent, buffer, got, overdue, taken, ending>>

Resume(t) == /\ st[t] \in {"fulfilled", "refused"}
             /\ st' = [st EXCEPT ![t] = "idle"]
             /\ got' = [got EXCEPT ![t] = 0]
             /\ UNCHANGED <<sent, buffer, consumers, overdue, delivering, taken, ending>>

Expire(t) == /\ st[t] = "waiting" /\ t \notin overdue
             /\ overdue' = overdue \cup {t}
             /\ UNCHANGED <<sent, buffer, consumers, st, got, delivering, taken, ending>>

\* Remove a consumer that was interrupted.
Leave(t) == /\ consumers' = Without(consumers, t)
            /\ st' = [st EXCEPT ![t] = "idle"]
            /\ overdue' = overdue \ {t}

\* Leaving an iterator interrupts the dequeues that it has pending.
\* Interrupting a fulfilled dequeue changes nothing, so it needs no action.
Interrupt(t) ==
  \/ st[t] \in {"joining", "waiting"} /\ Leave(t) /\ UNCHANGED <<sent, buffer, got, delivering, taken, ending>>
  \/ /\ st[t] = "fulfilled" /\ Bug = "restoreItem"
     /\ st' = [st EXCEPT ![t] = "idle"]
     /\ got' = [got EXCEPT ![t] = 0]
     /\ buffer' = <<got[t]>> \o buffer
     /\ delivering' = TRUE
     /\ UNCHANGED <<sent, consumers, overdue, taken, ending>>

\* End every remaining wait together.
RefuseAll == /\ consumers' = <<>>
             /\ st' = [t \in Tasks |-> IF t \in Range(consumers) THEN "refused" ELSE st[t]]
             /\ overdue' = {}

\* Refuse new items. The buffer can still be drained. Repeated calls change nothing.
Close == /\ phase = "open"
         /\ phase' = "closed"
         /\ IF Bug = "refuseBuffered" THEN RefuseAll ELSE UNCHANGED <<consumers, st, overdue>>
         /\ delivering' = (delivering \/ Bug # "closeQuietly")
         /\ UNCHANGED <<sent, buffer, got, taken, discards, handled>>

\* Take every buffered item out in one step. Repeated calls change nothing, and neither does
\* disposing a closed queue whose buffer is empty.
Dispose == /\ phase = "open" \/ (phase = "closed" /\ buffer # <<>>)
           /\ phase' = "disposed"
           /\ discards' = IF Bug = "loseDiscards" THEN <<>> ELSE buffer
           /\ buffer' = IF Bug = "keepDiscards" THEN buffer ELSE <<>>
           /\ delivering' = TRUE
           /\ UNCHANGED <<sent, consumers, st, got, overdue, taken, handled>>

\* Discard handling runs once per item, after the waits have ended. It can use the queue, and
\* its failure changes nothing.
Handle == /\ discards # <<>>
          /\ consumers = <<>> \/ Bug = "handleEarly"
          /\ handled' = Append(handled, Head(discards))
          /\ discards' = IF Bug = "handleTwice" /\ Head(discards) \notin Range(handled)
                         THEN discards ELSE Tail(discards)
          /\ UNCHANGED <<sent, buffer, consumers, st, got, overdue, delivering, taken, phase>>

\* One iteration of the delivery loop.
Deliver ==
  /\ delivering
  /\ UNCHANGED <<sent, ending>>
  /\ IF consumers = <<>> \/ (buffer = <<>> /\ phase = "open")
     THEN /\ delivering' = FALSE
          /\ UNCHANGED <<buffer, consumers, st, got, overdue, taken>>
     ELSE IF buffer = <<>>
     THEN \* Interruptions that came first are applied one by one, then the other waits end together.
          /\ IF overdue # {} /\ Bug # "refuseOverdue"
             THEN \E t \in overdue : Leave(t)
             ELSE RefuseAll
          /\ UNCHANGED <<buffer, got, taken, delivering>>
     ELSE LET t == IF Bug = "newestConsumer" THEN consumers[Len(consumers)] ELSE Head(consumers) IN
          IF t \in overdue /\ Bug # "ignoreOverdue"
          THEN \* The interruption came first, so the item stays for the next consumer.
               /\ Leave(t)
               /\ buffer' = IF Bug = "loseItem" THEN Tail(buffer) ELSE buffer
               /\ delivering' = (Bug # "strandNext")
               /\ UNCHANGED <<got, taken>>
          ELSE /\ Transfer(t)
               /\ consumers' = Without(consumers, t)
               /\ overdue' = overdue \ {t}
               /\ UNCHANGED delivering

Next == \/ \E t \in Tasks : Dequeue(t) \/ Join(t) \/ Resume(t) \/ Expire(t) \/ Interrupt(t)
        \/ Enqueue \/ Close \/ Dispose \/ Handle \/ Deliver

\* The host keeps running microtasks and abort listeners return, so the delivery loop advances.
\* Nothing obliges a caller to enqueue, dequeue, close or dispose, or a wait to be interrupted.
Fairness == WF_vars(Deliver) /\ WF_vars(Handle) /\ \A t \in Tasks : WF_vars(Resume(t)) /\ WF_vars(Join(t))

Spec == Init /\ [][Next]_vars /\ Fairness

-----------------------------------------------------------------------------
\* Safety

TypeOK == /\ sent \in 0..MaxItems
          /\ Range(buffer) \subseteq 1..MaxItems
          /\ Range(taken) \subseteq 1..MaxItems
          /\ st \in [Tasks -> States]
          /\ got \in [Tasks -> 0..MaxItems]
          /\ \A t \in Tasks : (got[t] # 0) <=> (st[t] = "fulfilled")
          /\ Range(consumers) = {t \in Tasks : st[t] = "waiting"}
          /\ Len(consumers) = Cardinality(Range(consumers))
          /\ overdue \subseteq Range(consumers)
          /\ delivering \in BOOLEAN
          /\ phase \in {"open", "closed", "disposed"}
          /\ Range(discards) \cup Range(handled) \subseteq 1..MaxItems

\* Every accepted item is buffered, was handed over or was discarded, and only once.
Conservation ==
  /\ Len(taken) + Len(buffer) + Len(discards) + Len(handled) = sent
  /\ Range(taken) \cup Range(buffer) \cup Range(discards) \cup Range(handled) = 1..sent

\* Items leave in the order they were accepted, also when they are discarded.
ItemOrder == LET all == taken \o handled \o discards \o buffer IN
             \A i, j \in DOMAIN all : i < j => all[i] <= all[j]

\* Outside the delivery loop, nobody waits while an item is buffered or the queue is closed.
NoStrandedConsumer == delivering \/ consumers = <<>> \/ (buffer = <<>> /\ phase = "open")

\* Closed queues accept nothing.
IntakeEnds == [][phase # "open" => sent' = sent]_vars

Served == {t \in Tasks : st[t] # "fulfilled" /\ st'[t] = "fulfilled"}

Refused == {t \in Tasks : st[t] # "refused" /\ st'[t] = "refused"}

\* An interruption that comes before the transfer or refusal wins, even if its timer is late.
InterruptionWins == [][(Served \cup Refused) \cap overdue = {}]_vars

\* Waits are refused only once nothing is left to deliver.
Exhaustion == [][Refused # {} => phase # "open" /\ buffer = <<>>]_vars

\* Discard handling sees a disposed queue without items or waits.
HandledAfterCommit ==
  [][handled' # handled => phase = "disposed" /\ buffer = <<>> /\ consumers = <<>>]_vars

\* A consumer is served only once everyone who arrived earlier has left the queue.
ArrivalOrder ==
  [][\A i \in DOMAIN consumers : \A t \in Served :
       (\A j \in 1..i : consumers[j] # t) => st'[consumers[i]] # "waiting"]_vars

\* Liveness

\* While items are buffered, every wait ends, even if new consumers keep arriving and expiring.
Progress == \A t \in Tasks :
  (buffer # <<>> /\ st[t] = "waiting") ~> (buffer = <<>> \/ st[t] # "waiting")

\* Closing ends every wait and disposal hands every remaining item to discard handling.
Completion == /\ \A t \in Tasks : (phase # "open" /\ st[t] = "waiting") ~> (st[t] # "waiting")
              /\ (discards # <<>>) ~> (discards = <<>>)
=============================================================================
