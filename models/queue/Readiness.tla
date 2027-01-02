----------------------------- MODULE Readiness -----------------------------
\* Waits for a queue to be ready for more items, and the watermarks that pause intake. Readiness is advice: it
\* reserves nothing, so anyone can take the space before the caller that was told resumes.
\* Consumers only take items at once here. Their waits and the ownership of items are in Fifo.tla, overflow
\* strategies in Overflow.tla and expiration, which frees space as a consumer does, in Expire.tla.
EXTENDS Integers, Sequences, FiniteSets

CONSTANTS
  Producers,  \* Callers that wait for space, each with one item.
  Watchers,   \* Callers that wait until the queue is ready. Each does so again and again.
  MaxItems,
  MaxCount, MaxWeight,    \* Capacity.
  HighCount, LowCount,    \* Intake pauses when either high mark is reached and resumes once both levels
  HighWeight, LowWeight,  \* are down to their low marks.
  Weights,
  Bug

Callers == Producers \cup Watchers

VARIABLES
  need,       \* What the item of each caller weighs. Chosen at the start and never changed.
  sent,       \* How many items the queue has accepted.
  buffer,     \* The weights of the items that it holds, oldest first.
  producers,  \* Waits for space in arrival order.
  watchers,   \* Waits for readiness in arrival order.
  st,         \* Where each caller is.
  paused,     \* Whether intake is paused, as last reported.
  phase,
  delivering,
  serving     \* The watcher that catches up with its interruptions, while listeners can run, or <<>>.

vars == <<need, sent, buffer, producers, watchers, st, paused, phase, delivering, serving>>

Range(s) == {s[i] : i \in DOMAIN s}
Without(s, x) == SelectSeq(s, LAMBDA y : y # x)

RECURSIVE Sum(_)
Sum(s) == IF s = <<>> THEN 0 ELSE Head(s) + Sum(Tail(s))

Init ==
  /\ need \in [Callers -> Weights]
  /\ sent = 0 /\ buffer = <<>> /\ producers = <<>> /\ watchers = <<>>
  /\ st = [c \in Callers |-> "idle"]
  /\ paused = FALSE /\ phase = "open" /\ delivering = FALSE /\ serving = <<>>

-----------------------------------------------------------------------------
\* Levels.

AtHigh == Len(buffer) >= HighCount \/ Sum(buffer) >= HighWeight
AtLow == Len(buffer) <= LowCount /\ Sum(buffer) <= LowWeight

\* What the loop is about to report.
Pausing ==
  IF ~paused THEN AtHigh
  ELSE CASE Bug = "resumeEarly" -> AtHigh
         [] Bug = "resumeEither" -> Len(buffer) > LowCount /\ Sum(buffer) > LowWeight
         [] OTHER -> ~AtLow

Held == IF Bug = "reserve" THEN Cardinality({c \in Watchers : st[c] = "ready"}) ELSE 0
Fits(w) == Len(buffer) + Held < MaxCount /\ Sum(buffer) + w <= MaxWeight
Ready(c) == (producers = <<>> \/ Bug = "passProducers") /\ ~Pausing /\ Fits(need[c])

-----------------------------------------------------------------------------
\* Calls. Those made by listeners during a delivery leave the rest to it.

\* Watermarks refuse nothing. Only capacity does.
TryEnqueue(w) ==
  /\ phase = "open" /\ sent < MaxItems /\ producers = <<>> /\ Fits(w)
  /\ sent' = sent + 1
  /\ buffer' = Append(buffer, w)
  /\ delivering' = TRUE
  /\ UNCHANGED <<need, producers, watchers, st, paused, phase, serving>>

WaitForSpace(p) ==
  /\ phase = "open" /\ st[p] = "idle"
  /\ producers # <<>> \/ ~Fits(need[p])
  /\ producers' = Append(producers, p)
  /\ st' = [st EXCEPT ![p] = "waiting"]
  /\ delivering' = TRUE
  /\ UNCHANGED <<need, sent, buffer, watchers, paused, phase, serving>>

\* Without producers that wait, a consumer starts the loop only if intake is paused or somebody watches.
Take ==
  /\ buffer # <<>>
  /\ buffer' = Tail(buffer)
  /\ delivering' = (delivering \/ (Bug # "takeQuietly" /\ (producers # <<>> \/ paused \/ watchers # <<>>)))
  /\ UNCHANGED <<need, sent, producers, watchers, st, paused, phase, serving>>

WhenReady(c) ==
  /\ phase = "open" /\ st[c] = "idle"
  /\ IF Ready(c)
     THEN st' = [st EXCEPT ![c] = "ready"] /\ UNCHANGED watchers
     ELSE st' = [st EXCEPT ![c] = "waiting"] /\ watchers' = Append(watchers, c)
  /\ UNCHANGED <<need, sent, buffer, producers, paused, phase, delivering, serving>>

Interrupt(c) ==
  /\ st[c] = "waiting"
  /\ st' = [st EXCEPT ![c] = "interrupted"]
  /\ producers' = Without(producers, c)
  /\ watchers' = IF Bug = "keepWatcher" THEN watchers ELSE Without(watchers, c)
  /\ delivering' = (delivering \/ (c \in Producers /\ Bug # "leaveQuietly"))
  /\ UNCHANGED <<need, sent, buffer, paused, phase, serving>>

Resume(c) ==
  /\ st[c] \in {"ready", "accepted", "interrupted", "refused"}
  /\ st' = [st EXCEPT ![c] = "idle"]
  /\ UNCHANGED <<need, sent, buffer, producers, watchers, paused, phase, delivering, serving>>

\* Disposal does the same and then empties the buffer.
Close ==
  /\ phase = "open"
  /\ phase' = "closed"
  /\ LET ended == Range(producers) \cup (IF Bug = "closeQuietly" THEN {} ELSE Range(watchers)) IN
     /\ st' = [c \in Callers |-> IF c \in ended THEN "refused" ELSE st[c]]
     /\ producers' = <<>>
     /\ watchers' = SelectSeq(watchers, LAMBDA c : c \notin ended)
  /\ delivering' = TRUE
  /\ UNCHANGED <<need, sent, buffer, paused, serving>>

-----------------------------------------------------------------------------
\* The loop. Each step is one action, because listeners and observers can use the queue in between.

Admit ==
  LET p == Head(producers) IN
  /\ producers' = Tail(producers)
  /\ st' = [st EXCEPT ![p] = "accepted"]
  /\ sent' = sent + 1
  /\ buffer' = Append(buffer, need[p])
  /\ UNCHANGED <<need, watchers, paused, phase, delivering, serving>>

Report ==
  /\ paused' = Pausing
  /\ UNCHANGED <<need, sent, buffer, producers, watchers, st, phase, delivering, serving>>

\* Finds the first watcher to tell. Catching up with it follows, which can change what it would be told.
Choose(c) ==
  /\ serving' = <<c>>
  /\ UNCHANGED <<need, sent, buffer, producers, watchers, st, paused, phase, delivering>>

Tell ==
  LET c == serving[1] IN
  /\ serving' = <<>>
  /\ IF st[c] = "waiting" /\ (Ready(c) \/ Bug = "skipRecheck")
     THEN /\ st' = [st EXCEPT ![c] = "ready"]
          /\ watchers' = Without(watchers, c)
          /\ delivering' = (Bug # "tellOne")
     ELSE UNCHANGED <<st, watchers, delivering>>
  /\ UNCHANGED <<need, sent, buffer, producers, paused, phase>>

Stop ==
  /\ delivering' = FALSE
  /\ UNCHANGED <<need, sent, buffer, producers, watchers, st, paused, phase, serving>>

Deliver ==
  LET able == SelectSeq(watchers, Ready) IN
  /\ delivering
  /\ IF serving # <<>> THEN Tell
     ELSE IF producers # <<>> /\ Fits(need[Head(producers)]) /\ sent < MaxItems THEN Admit
     ELSE IF phase = "open" /\ paused # Pausing THEN Report
     ELSE IF phase = "open" /\ able # <<>> THEN Choose(Head(able))
     ELSE Stop

Next == \/ Take \/ Close \/ Deliver
        \/ \E w \in Weights : TryEnqueue(w)
        \/ \E p \in Producers : WaitForSpace(p)
        \/ \E c \in Watchers : WhenReady(c)
        \/ \E c \in Callers : Interrupt(c) \/ Resume(c)

\* The loop runs to its end and consumers keep taking items.
Fairness == WF_vars(Deliver) /\ WF_vars(Take)

Spec == Init /\ [][Next]_vars /\ Fairness

-----------------------------------------------------------------------------
\* What callers are promised.

TypeOK ==
  /\ sent \in 0..MaxItems /\ paused \in BOOLEAN /\ phase \in {"open", "closed"}
  /\ Range(buffer) \subseteq Weights
  /\ Range(producers) \subseteq Producers /\ Range(watchers) \subseteq Watchers

\* The queue never holds more than its capacity, whatever the watermarks say.
WithinCapacity == Len(buffer) <= MaxCount /\ Sum(buffer) <= MaxWeight

\* The queue keeps a wait exactly as long as its caller waits.
NoRetainedWait ==
  /\ \A c \in Callers : (st[c] = "waiting") = (c \in Range(producers) \cup Range(watchers))
  /\ Len(watchers) = Cardinality(Range(watchers))

AtRest == ~delivering
Space(w) == Len(buffer) < MaxCount /\ Sum(buffer) + w <= MaxWeight

\* At rest, intake is paused at either high mark and not once both levels are low.
MarksHold == AtRest /\ phase = "open" => (AtHigh => paused) /\ (AtLow => ~paused)

\* In between, nothing changes.
Hysteresis == [][(~paused /\ paused' => AtHigh) /\ (paused /\ ~paused' => AtLow)]_vars

\* A caller is told only if its item would be accepted at that moment and intake is not paused.
Truthful == [][\A c \in Watchers :
  st[c] # "ready" /\ st'[c] = "ready" =>
    phase = "open" /\ producers = <<>> /\ Space(need[c]) /\ ~AtHigh /\ (paused => AtLow)]_vars

\* Nobody waits at rest for what has already happened. Callers that were told hold nothing back from producers.
NoStrandedWatcher == AtRest => \A c \in Range(watchers) :
  phase = "open" /\ (producers # <<>> \/ paused \/ ~Space(need[c]))
NoStrandedProducer == AtRest /\ producers # <<>> => ~Space(need[Head(producers)]) \/ sent = MaxItems

\* NOT promised. Another producer can take the space before the caller resumes.
Reserved == \A c \in Watchers : st[c] = "ready" /\ phase = "open" => Space(need[c])

\* Every wait for readiness ends if consumers take what the queue holds and producers stop adding to it. A
\* producer that the model has no items left for would wait forever.
Answered == \A c \in Watchers :
  st[c] = "waiting" ~> (st[c] # "waiting" \/ (producers # <<>> /\ sent = MaxItems))
=============================================================================
