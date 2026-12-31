----------------------------- MODULE Rendezvous -----------------------------
\* Queue without a buffer. A producer owns its item until a consumer takes it, in one step.
\* A call that finds nobody ahead of it looks for a peer that already waits. Otherwise it joins its own line.
\* One loop pairs those who wait. Looking for a peer and the loop both check for overdue deadlines, which runs
\* abort listeners that can use the queue. So each turn is one action, and other calls interleave between actions.
\* Only one of the two runs at a time. Calls made meanwhile join their line and leave the rest to the loop.
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
  Tasks,     \* Consumers. Each has at most one dequeue at a time.
  Producers, \* Each has at most one enqueue at a time.
  MaxItems,  \* How many items producers offer. Items are numbered in the order they are offered.
  MaxDequeues, \* How many dequeues tasks start. Abort listeners could otherwise add overdue peers forever.
  MaxWaitingProducers,
  MaxWaitingConsumers,
  Bug        \* "none", or the rule to break. See the uses below.

Callers == Tasks \cup Producers
Nobody == "nobody"
Loop == "loop"

VARIABLES
  producers, \* Waiting producers in arrival order.
  consumers, \* Waiting tasks in arrival order.
  st,        \* Each caller's progress.
  item,      \* The item that a producer offers or a fulfilled task owns, or 0.
  overdue,   \* Callers that were interrupted without the queue having noticed.
  running,   \* Who is changing the queue: a caller that looks for a peer, the loop or nobody.
  phase,     \* Whether the queue is open, closed or disposed.
  offered,   \* How many items have been offered.
  asked,     \* How many dequeues have started.
  kept,      \* History: items that stayed with their producer, in order.
  taken,     \* History: items handed to a consumer, in order.
  cut,       \* History: callers that looked for a peer, not overdue, when the queue closed.
  ahead      \* History: those who waited on the same side when a caller arrived, and still do.

vars == <<producers, consumers, st, item, overdue, running, phase, offered, asked, kept, taken, cut, ahead>>

\* idle -> calling (-> closing) -> joining -> waiting -> fulfilled or refused -> idle
\* "calling" means that the caller looks for a peer that waits. Finding one fulfills it at once.
\* "joining" means that it found none and is subscribing to its interruption sources.
\* "fulfilled" means that the promise has resolved but the caller has yet to resume.
\* "closing" means that closure ended the call while it looked for a peer, before it could return.
\* "refused" means that closure ended the call.
States == {"idle", "calling", "closing", "joining", "waiting", "fulfilled", "refused"}

Range(q) == {q[i] : i \in DOMAIN q}
Without(q, gone) == SelectSeq(q, LAMBDA u : u \notin gone)
LineOf(c) == IF c \in Tasks THEN consumers ELSE producers
PeersOf(c) == IF c \in Tasks THEN producers ELSE consumers
LimitOf(c) == IF c \in Tasks THEN MaxWaitingConsumers ELSE MaxWaitingProducers

Init == /\ producers = <<>>
        /\ consumers = <<>>
        /\ st = [c \in Callers |-> "idle"]
        /\ item = [c \in Callers |-> 0]
        /\ overdue = {}
        /\ running = Nobody
        /\ phase = "open"
        /\ offered = 0
        /\ asked = 0
        /\ kept = <<>>
        /\ taken = <<>>
        /\ cut = {}
        /\ ahead = [c \in Callers |-> {}]

-----------------------------------------------------------------------------
RECURSIVE Items(_)
Items(callers) == IF callers = {} THEN <<>>
                  ELSE LET c == CHOOSE c \in callers : TRUE IN <<item[c]>> \o Items(callers \ {c})

\* End these calls without a handoff. Producers keep their items.
End(gone, outcome) ==
  /\ producers' = Without(producers, gone)
  /\ consumers' = Without(consumers, gone)
  /\ st' = [c \in Callers |-> IF c \in gone THEN outcome ELSE st[c]]
  /\ item' = [c \in Callers |-> IF c \in gone THEN 0 ELSE item[c]]
  /\ kept' = kept \o Items(gone \cap Producers)
  /\ overdue' = overdue \ gone
  /\ ahead' = [c \in Callers |-> IF c \in gone THEN {} ELSE ahead[c] \ gone]
  /\ UNCHANGED <<phase, offered, asked, taken, cut>>

\* The item moves from the producer to the task and both calls succeed, all in one step.
Transfer(p, t) ==
  LET gone == IF Bug = "keepProducer" THEN {t} ELSE {p, t} IN
  /\ producers' = Without(producers, gone)
  /\ consumers' = Without(consumers, gone)
  /\ st' = [c \in Callers |-> IF c \in gone THEN "fulfilled" ELSE st[c]]
  /\ item' = [c \in Callers |-> IF c = t THEN item[p] ELSE IF c \in gone THEN 0 ELSE item[c]]
  /\ taken' = Append(taken, item[p])
  /\ overdue' = overdue \ gone
  /\ ahead' = [c \in Callers |-> IF c \in gone THEN {} ELSE ahead[c] \ gone]
  /\ UNCHANGED <<phase, offered, asked, kept, cut>>

\* Start an enqueue or dequeue. If nobody is ahead, look for a peer. A call that is refused because
\* the queue is closed or too many wait changes nothing.
Call(c) ==
  /\ st[c] = "idle"
  /\ phase = "open"
  /\ IF c \in Producers
     THEN /\ offered < MaxItems
          /\ offered' = offered + 1
          /\ item' = [item EXCEPT ![c] = offered + 1]
          /\ UNCHANGED asked
     ELSE /\ asked < MaxDequeues
          /\ asked' = asked + 1
          /\ UNCHANGED <<offered, item>>
  /\ IF running = Nobody /\ (LineOf(c) = <<>> \/ Bug = "barge")
     THEN /\ st' = [st EXCEPT ![c] = "calling"]
          /\ running' = c
     ELSE /\ Len(LineOf(c)) < LimitOf(c)
          /\ st' = [st EXCEPT ![c] = "joining"]
          /\ UNCHANGED running
  /\ ahead' = [ahead EXCEPT ![c] = Range(LineOf(c))]
  /\ UNCHANGED <<producers, consumers, overdue, phase, kept, taken, cut>>

\* One turn of looking for a peer. The loop runs afterwards, because others can have joined meanwhile.
\* An immediate call gives up without a peer. Others then join their line, unless too many wait.
Look(c) ==
  LET peers == PeersOf(c)
      after == IF Bug = "callQuietly" THEN Nobody ELSE Loop IN
  /\ running = c
  /\ IF (st[c] = "closing" /\ Bug # "callClosed") \/ (c \in overdue /\ Bug # "ignoreCaller")
     THEN \* Whichever came first is reported, the interruption or closure.
          /\ End({c}, IF st[c] = "closing" /\ Bug # "forgetClosure" THEN "refused" ELSE "idle")
          /\ running' = after
     ELSE IF peers = <<>>
     THEN /\ running' = after
          /\ \/ End({c}, "idle")
             \/ /\ Len(LineOf(c)) < LimitOf(c)
                /\ st' = [st EXCEPT ![c] = "joining"]
                /\ UNCHANGED <<producers, consumers, item, overdue, phase, offered, asked, kept, taken, ahead, cut>>
     ELSE IF Head(peers) \in overdue /\ Bug # "ignorePeer"
     THEN End({Head(peers)}, "idle") /\ UNCHANGED running
     ELSE /\ IF c \in Producers THEN Transfer(c, Head(peers)) ELSE Transfer(Head(peers), c)
          /\ running' = after

\* Join the line and start the loop, because a peer or closure can have arrived meanwhile. The limit
\* is checked again, because others can have joined.
Join(c) ==
  /\ st[c] = "joining"
  /\ IF phase = "open" /\ c \notin overdue /\ (Len(LineOf(c)) < LimitOf(c) \/ Bug = "joinBlindly")
     THEN /\ producers' = IF c \in Producers THEN Append(producers, c) ELSE producers
          /\ consumers' = IF c \in Tasks THEN Append(consumers, c) ELSE consumers
          /\ st' = [st EXCEPT ![c] = "waiting"]
          /\ ahead' = [ahead EXCEPT ![c] = Range(LineOf(c))]
          /\ running' = IF running = Nobody /\ Bug # "joinQuietly" THEN Loop ELSE running
          /\ UNCHANGED <<item, overdue, phase, offered, asked, kept, taken, cut>>
     ELSE /\ End({c}, IF phase # "open" /\ c \notin overdue THEN "refused" ELSE "idle")
          /\ UNCHANGED running

Resume(c) == /\ st[c] \in {"fulfilled", "refused"}
             /\ st' = [st EXCEPT ![c] = "idle"]
             /\ item' = [item EXCEPT ![c] = 0]
             /\ UNCHANGED <<producers, consumers, overdue, running, phase, offered, asked, kept, taken, ahead, cut>>

\* A deadline passes before its timer fires. A caller that looks for a peer has no subscription
\* yet, so it notices every kind of interruption late.
Expire(c) == /\ st[c] \in {"calling", "joining", "waiting"} /\ c \notin overdue
             /\ overdue' = overdue \cup {c}
             /\ UNCHANGED <<producers, consumers, st, item, running, phase, offered, asked, kept, taken, ahead, cut>>

\* Leaving an iterator also interrupts the dequeues that it has pending. Nobody behind can be served
\* because of this, since peers never wait outside the loop. Interrupting a fulfilled caller changes nothing.
Interrupt(c) == /\ st[c] \in {"joining", "waiting"}
                /\ End({c}, "idle")
                /\ UNCHANGED running

\* Closure ends a call that looks for a peer at once, unless an interruption came first.
EndSearch == /\ st' = [c \in Callers |->
                       IF st[c] = "calling" /\ (c \notin overdue \/ Bug = "closeCaller") /\ Bug # "closeSearchQuietly"
                       THEN "closing" ELSE st[c]]
             /\ cut' = {c \in Callers \ overdue : st[c] = "calling"}

Close == /\ phase = "open"
         /\ phase' = "closed"
         /\ EndSearch
         /\ running' = IF running = Nobody /\ Bug # "closeQuietly" THEN Loop ELSE running
         /\ UNCHANGED <<producers, consumers, item, overdue, offered, asked, kept, taken, ahead>>

\* Interruptions that came first are applied one by one, then the other waits end together.
EndWaits(waiting) == IF waiting \cap overdue # {}
                     THEN \E c \in waiting \cap overdue : End({c}, "idle")
                     ELSE End(waiting, "refused")

\* Disposal has nothing to discard.
Dispose == /\ phase = "open"
           /\ phase' = "disposed"
           /\ EndSearch
           /\ UNCHANGED <<producers, consumers, item, overdue, running, offered, asked, kept, taken, ahead>>

\* Both end the waits themselves, even while the loop or a caller runs. If nobody does, the
\* model leaves it to the loop, which ends them in the same way.
EndClosed == /\ phase = "disposed" \/ (phase = "closed" /\ running # Nobody)
             /\ Range(producers) \cup Range(consumers) # {}
             /\ EndWaits(Range(producers) \cup Range(consumers))
             /\ UNCHANGED running

\* Pair the oldest producer with the oldest consumer.
Pair ==
  LET p == Head(producers)
      t == IF Bug = "newestConsumer" THEN consumers[Len(consumers)] ELSE Head(consumers) IN
  IF t \in overdue /\ Bug # "ignoreConsumer"
  THEN IF Bug = "loseItem"
       THEN \* The item leaves its producer before the consumer is sure to receive it.
            /\ producers' = Tail(producers)
            /\ st' = [st EXCEPT ![p] = "fulfilled"]
            /\ item' = [item EXCEPT ![p] = 0]
            /\ overdue' = overdue \ {p}
            /\ ahead' = [c \in Callers |-> ahead[c] \ {p}]
            /\ UNCHANGED <<consumers, phase, offered, asked, kept, taken, cut>>
       ELSE End({t}, "idle")
  ELSE IF p \in overdue /\ Bug # "ignoreProducer" THEN End({p}, "idle")
  ELSE Transfer(p, t)

\* One turn of the loop.
Deliver ==
  /\ running = Loop
  /\ IF phase # "open" /\ producers # <<>> /\ Bug # "pairClosed"
     THEN EndWaits(Range(producers)) /\ UNCHANGED running
     ELSE IF producers # <<>> /\ consumers # <<>> THEN Pair /\ UNCHANGED running
     ELSE IF phase # "open" /\ consumers # <<>>
     THEN EndWaits(Range(consumers)) /\ UNCHANGED running
     ELSE /\ running' = Nobody
          /\ UNCHANGED <<producers, consumers, st, item, overdue, phase, offered, asked, kept, taken, ahead, cut>>

Next == \/ \E c \in Callers : Call(c) \/ Look(c) \/ Join(c) \/ Resume(c) \/ Expire(c) \/ Interrupt(c)
        \/ Close \/ Dispose \/ EndClosed \/ Deliver

\* The host keeps running microtasks and abort listeners return, so every started step finishes.
\* Nothing obliges a caller to enqueue, dequeue, close or dispose, or a call to be interrupted.
Fairness == /\ WF_vars(Deliver) /\ WF_vars(EndClosed)
            /\ \A c \in Callers : WF_vars(Look(c)) /\ WF_vars(Join(c)) /\ WF_vars(Resume(c))

Spec == Init /\ [][Next]_vars /\ Fairness

-----------------------------------------------------------------------------
\* Safety

Offering == {p \in Producers : st[p] \in {"calling", "closing", "joining", "waiting"}}

TypeOK == /\ st \in [Callers -> States]
          /\ item \in [Callers -> 0..MaxItems]
          /\ \A p \in Producers : (item[p] # 0) <=> (p \in Offering)
          /\ \A t \in Tasks : (item[t] # 0) <=> (st[t] = "fulfilled")
          /\ Range(producers) = {p \in Producers : st[p] = "waiting"}
          /\ Len(producers) = Cardinality(Range(producers))
          /\ Range(consumers) = {t \in Tasks : st[t] = "waiting"}
          /\ Len(consumers) = Cardinality(Range(consumers))
          /\ overdue \subseteq {c \in Callers : st[c] \in {"calling", "joining", "waiting"}}
          /\ running \in {Nobody, Loop} \cup Callers
          /\ \A c \in Callers : (st[c] \in {"calling", "closing"}) <=> (running = c)
          /\ phase \in {"open", "closed", "disposed"}
          /\ cut \subseteq Callers

Bounded == /\ Len(producers) <= MaxWaitingProducers
           /\ Len(consumers) <= MaxWaitingConsumers

\* Every offered item is still with its producer, was handed over or was kept, and only once.
Conservation ==
  /\ Len(taken) + Len(kept) + Cardinality(Offering) = offered
  /\ Range(taken) \cup Range(kept) \cup {item[p] : p \in Offering} = 1..offered

\* Outside the loop, a producer and a consumer never both wait, and nobody waits on a closed queue.
NoStrandedPeer == \/ running # Nobody
                  \/ phase = "disposed" \* EndClosed runs in the same turn.
                  \/ producers = <<>> /\ consumers = <<>>
                  \/ phase = "open" /\ (producers = <<>> \/ consumers = <<>>)

Served == {c \in Callers : st[c] # "fulfilled" /\ st'[c] = "fulfilled"}
Refused == {c \in Callers : st[c] # "refused" /\ st'[c] = "refused"}

\* A producer succeeds exactly when a consumer receives its item.
Handoff == [][/\ Cardinality(Served \cap Producers) = Len(taken') - Len(taken)
              /\ Cardinality(Served \cap Tasks) = Len(taken') - Len(taken)]_vars

\* An interruption that comes before the handoff or refusal wins, on either side.
InterruptionWins == [][(Served \cup Refused) \cap overdue = {}]_vars

\* Closure that comes before an interruption ends a call that looks for a peer. The order is not checked
\* for those who wait, because an overdue deadline that closing applies first can interrupt others.
ClosureWins ==
  [][\A c \in cut : st[c] \in {"calling", "closing"} => st'[c] \in {st[c], "closing", "refused"}]_vars

\* A caller is served only once everyone who waited on its side when it arrived has left. It arrives as it
\* starts to look for a peer and, if it finds none, again as it joins its line. Others can join in between.
ArrivalOrder == [][\A c \in Served : ahead[c] = {}]_vars

\* Nothing is handed over once the queue is closed.
IntakeEnds == [][phase # "open" => taken' = taken]_vars

\* Liveness

\* While producers wait, every waiting consumer is served or leaves, and the reverse.
Progress == \A c \in Callers :
  (st[c] = "waiting" /\ PeersOf(c) # <<>>) ~> (st[c] # "waiting" \/ PeersOf(c) = <<>>)

\* A call finds out whether a peer waits, and closing ends every wait.
Completion == \A c \in Callers : /\ (st[c] \in {"calling", "closing"}) ~> (st[c] \notin {"calling", "closing"})
                                 /\ (phase # "open" /\ st[c] = "waiting") ~> (st[c] # "waiting")
=============================================================================
