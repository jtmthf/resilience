------------------------------- MODULE Fifo -------------------------------
\* FIFO queue. Producers hand items to consumers, through a buffer when nobody waits.
\* An enqueued item is buffered first and one delivery loop then moves items to waiting consumers.
\* Finding an overdue deadline runs abort listeners, which can use the queue before the loop continues.
\* So each iteration of the loop is one action, and other calls interleave only between actions.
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
  taken        \* History: every item handed to a consumer, in order.

vars == <<sent, buffer, consumers, st, got, overdue, delivering, taken>>

\* idle -> joining -> waiting -> fulfilled -> idle
\* "joining" means that the task found no item and is subscribing to its interruption sources.
\* Subscribing reads the caller's clock, which can use the queue before the task has joined.
\* "fulfilled" means that the promise has resolved but the caller has yet to resume.
States == {"idle", "joining", "waiting", "fulfilled"}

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

-----------------------------------------------------------------------------
\* The queue owns the item at once, so a producer is never interrupted halfway.
Enqueue == /\ sent < MaxItems
           /\ sent' = sent + 1
           /\ buffer' = IF Bug = "newestItem" THEN <<sent + 1>> \o buffer ELSE Append(buffer, sent + 1)
           /\ delivering' = TRUE
           /\ UNCHANGED <<consumers, st, got, overdue, taken>>

\* Give the oldest item to a task. Ownership moves in this one step.
Transfer(t) == /\ buffer' = IF Bug = "keepItem" THEN buffer ELSE Tail(buffer)
               /\ taken' = Append(taken, Head(buffer))
               /\ got' = [got EXCEPT ![t] = Head(buffer)]
               /\ st' = [st EXCEPT ![t] = "fulfilled"]

\* Take a buffered item at once unless others wait. Otherwise prepare to join them.
\* An immediate dequeue either takes this first branch or changes nothing.
Dequeue(t) == /\ st[t] = "idle"
              /\ IF buffer # <<>> /\ (consumers = <<>> \/ Bug = "barge")
                 THEN /\ Transfer(t)
                      /\ UNCHANGED consumers
                 ELSE /\ st' = [st EXCEPT ![t] = "joining"]
                      /\ UNCHANGED <<consumers, buffer, taken, got>>
              /\ UNCHANGED <<sent, overdue, delivering>>

\* Join the consumers and start the loop, because an item can have arrived meanwhile.
Join(t) == /\ st[t] = "joining"
           /\ consumers' = Append(consumers, t)
           /\ st' = [st EXCEPT ![t] = "waiting"]
           /\ delivering' = (delivering \/ Bug # "joinQuietly")
           /\ UNCHANGED <<sent, buffer, got, overdue, taken>>

Resume(t) == /\ st[t] = "fulfilled"
             /\ st' = [st EXCEPT ![t] = "idle"]
             /\ got' = [got EXCEPT ![t] = 0]
             /\ UNCHANGED <<sent, buffer, consumers, overdue, delivering, taken>>

Expire(t) == /\ st[t] = "waiting" /\ t \notin overdue
             /\ overdue' = overdue \cup {t}
             /\ UNCHANGED <<sent, buffer, consumers, st, got, delivering, taken>>

\* Remove a consumer that was interrupted.
Leave(t) == /\ consumers' = Without(consumers, t)
            /\ st' = [st EXCEPT ![t] = "idle"]
            /\ overdue' = overdue \ {t}

\* Interrupting a fulfilled dequeue changes nothing, so it needs no action.
Interrupt(t) ==
  \/ st[t] \in {"joining", "waiting"} /\ Leave(t) /\ UNCHANGED <<sent, buffer, got, delivering, taken>>
  \/ /\ st[t] = "fulfilled" /\ Bug = "restoreItem"
     /\ st' = [st EXCEPT ![t] = "idle"]
     /\ got' = [got EXCEPT ![t] = 0]
     /\ buffer' = <<got[t]>> \o buffer
     /\ delivering' = TRUE
     /\ UNCHANGED <<sent, consumers, overdue, taken>>

\* One iteration of the delivery loop.
Deliver ==
  /\ delivering
  /\ UNCHANGED sent
  /\ IF buffer = <<>> \/ consumers = <<>>
     THEN /\ delivering' = FALSE
          /\ UNCHANGED <<buffer, consumers, st, got, overdue, taken>>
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
        \/ Enqueue \/ Deliver

\* The host keeps running microtasks and abort listeners return, so the delivery loop advances.
\* Nothing obliges a caller to enqueue or dequeue, or a wait to be interrupted.
Fairness == WF_vars(Deliver) /\ \A t \in Tasks : WF_vars(Resume(t)) /\ WF_vars(Join(t))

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

\* Every accepted item is either buffered or was handed over, and only once.
Conservation == /\ Len(taken) + Len(buffer) = sent
                /\ Range(taken) \cup Range(buffer) = 1..sent

\* Items leave in the order they were accepted.
ItemOrder == LET all == taken \o buffer IN \A i, j \in DOMAIN all : i < j => all[i] <= all[j]

\* Outside the delivery loop, nobody waits while an item is buffered.
NoStrandedConsumer == delivering \/ buffer = <<>> \/ consumers = <<>>

Served == {t \in Tasks : st[t] # "fulfilled" /\ st'[t] = "fulfilled"}

\* An interruption that comes before the transfer wins, even if its timer is late.
InterruptionWins == [][Served \cap overdue = {}]_vars

\* A consumer is served only once everyone who arrived earlier has left the queue.
ArrivalOrder ==
  [][\A i \in DOMAIN consumers : \A t \in Served :
       (\A j \in 1..i : consumers[j] # t) => st'[consumers[i]] # "waiting"]_vars

\* Liveness

\* While items are buffered, every wait ends, even if new consumers keep arriving and expiring.
Progress == \A t \in Tasks :
  (buffer # <<>> /\ st[t] = "waiting") ~> (buffer = <<>> \/ st[t] # "waiting")
=============================================================================
