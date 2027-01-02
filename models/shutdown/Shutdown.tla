------------------------------ MODULE Shutdown ------------------------------
\* Graceful shutdown. The components of a stage stop concurrently, and the next stage begins once they have
\* all finished. Components still running after the grace period are asked to cancel. After a second period,
\* the callers get a report of what is left, and the shutdown goes on without them.
\* The work of a component uses the resources of every later stage, which is why the order matters.
EXTENDS Naturals, FiniteSets

CONSTANTS
  First, Second, Third,  \* The components of each stage. A stage can be empty.
  Callers,               \* Callers of run(). Each has at most one wait at a time.
  Bug                    \* "none", or the rule to break. See the uses below.

VARIABLES
  phase,    \* What the shutdown is doing. See Phases.
  stage,    \* The stage that is stopping. Zero before the shutdown begins.
  stop,     \* Each component's stop function.
  cancel,   \* Each component's cancel function.
  starts,   \* How often each component was told to stop.
  erred,    \* Calls that failed, as <<component, "stop" or "cancel">>.
  noted,    \* Failures that the shutdown has collected.
  report,   \* What run() tells every caller.
  final,    \* What quiescence tells.
  told,     \* Whether the waiting callers have been told of the report.
  st,       \* Each caller's progress through a wait.
  got       \* The report that each caller received.

vars == <<phase, stage, stop, cancel, starts, erred, noted, report, final, told, st, got>>

Components == First \cup Second \cup Third
Stages == 1..3
Members(s) == CASE s = 1 -> First [] s = 2 -> Second [] s = 3 -> Third [] OTHER -> {}
StageOf(c) == CHOOSE s \in Stages : c \in Members(s)

\* ready -> stopping -> cancelling -> incomplete, any of which but the first can lead to complete
Phases == {"ready", "stopping", "cancelling", "incomplete", "complete"}
CallStates == {"none", "running", "done"}

Nothing == [kind |-> "none", running |-> {}, unstarted |-> {}, failures |-> {}]

\* A component is busy until all its calls have ended, because a cancellation can also use resources.
BusyIn(stops, cancels) == {c \in Components : stops[c] = "running" \/ cancels[c] = "running"}
Busy == BusyIn(stop, cancel)
Unstarted == {c \in Components : stop[c] = "none"}
Expired == phase \in {"cancelling", "incomplete"}

Init == /\ phase = "ready"
        /\ stage = 0
        /\ stop = [c \in Components |-> "none"]
        /\ cancel = [c \in Components |-> "none"]
        /\ starts = [c \in Components |-> 0]
        /\ erred = {}
        /\ noted = {}
        /\ report = Nothing
        /\ final = Nothing
        /\ told = FALSE
        /\ st = [o \in Callers |-> "idle"]
        /\ got = [o \in Callers |-> Nothing]

-----------------------------------------------------------------------------
\* Stages

\* The next stage that has components, or 4 if there is none.
NextStage(s) == LET later == {n \in Stages : n > s /\ Members(n) # {}}
                IN IF later = {} THEN 4 ELSE CHOOSE n \in later : \A m \in later : n <= m

\* Begins the stage after s in the same step, or ends the shutdown if s was the last.
\* After the grace period, components are asked to cancel as soon as they have been told to stop.
Advance(s, stops, cancels, failures) ==
  LET next == NextStage(s)
      begun == Members(next)
      late == IF Expired /\ Bug # "startUncancelled" THEN begun ELSE {}
  IN /\ stage' = next
     /\ stop' = [c \in Components |-> IF c \in begun THEN "running" ELSE stops[c]]
     /\ cancel' = [c \in Components |-> IF c \in late THEN "running" ELSE cancels[c]]
     /\ starts' = [c \in Components |-> starts[c] + IF c \in begun THEN 1 ELSE 0]
     /\ IF next = 4
        THEN LET result == [kind |-> "complete", running |-> {}, unstarted |-> {}, failures |-> failures]
             IN /\ phase' = "complete"
                /\ final' = result
                /\ report' = IF report = Nothing \/ Bug = "rewriteReport" THEN result ELSE report
        ELSE UNCHANGED <<phase, final, report>>

Begin == /\ phase = "ready"
         /\ phase' = "stopping"
         /\ stage' = NextStage(0)
         /\ stop' = [c \in Components |-> IF c \in Members(NextStage(0)) THEN "running" ELSE "none"]
         /\ starts' = [c \in Components |-> IF c \in Members(NextStage(0)) THEN 1 ELSE 0]
         /\ UNCHANGED <<cancel, erred, noted, report, final, told, st, got>>

\* A call of a component ends, either way. The last one of its stage begins the next stage.
End(c, call, fails) ==
  LET stops == IF call = "stop" THEN [stop EXCEPT ![c] = "done"] ELSE stop
      cancels == IF call = "cancel" THEN [cancel EXCEPT ![c] = "done"] ELSE cancel
      left == IF Bug = "ignoreCancelCall" THEN {d \in Components : stops[d] = "running"}
              ELSE BusyIn(stops, cancels)
      failures == IF fails /\ ~(Bug = "loseLateFailure" /\ phase = "incomplete")
                  THEN noted \cup {<<c, call>>} ELSE noted
      halts == (Bug = "haltOnFailure" /\ fails) \/ (Bug = "stopTracking" /\ phase = "incomplete")
  IN /\ IF call = "stop" THEN stop[c] = "running" ELSE cancel[c] = "running"
     /\ erred' = IF fails THEN erred \cup {<<c, call>>} ELSE erred
     /\ noted' = failures
     /\ IF left \cap Members(stage) = {} /\ phase # "complete" /\ ~halts
        THEN Advance(stage, stops, cancels, failures)
        ELSE /\ stop' = stops /\ cancel' = cancels
             /\ UNCHANGED <<phase, stage, starts, report, final>>
     /\ UNCHANGED <<told, st, got>>

-----------------------------------------------------------------------------
\* Budgets

GraceEnds == /\ phase = "stopping"
             /\ phase' = "cancelling"
             /\ cancel' = [c \in Components |-> IF stop[c] = "running" THEN "running" ELSE cancel[c]]
             /\ UNCHANGED <<stage, stop, starts, erred, noted, report, final, told, st, got>>

\* The second period begins with the cancellation, so it cannot end before.
WaitEnds ==
  /\ phase = "cancelling"
  /\ phase' = "incomplete"
  /\ report' = [kind |-> "incomplete", running |-> Busy, unstarted |-> Unstarted, failures |-> noted]
  /\ IF Bug = "disposeAnyway" /\ Unstarted # {}
     THEN /\ stop' = [c \in Components |-> IF c \in Unstarted THEN "running" ELSE stop[c]]
          /\ starts' = [c \in Components |-> starts[c] + IF c \in Unstarted THEN 1 ELSE 0]
     ELSE UNCHANGED <<stop, starts>>
  /\ UNCHANGED <<stage, cancel, erred, noted, final, told, st, got>>

-----------------------------------------------------------------------------
\* Callers

\* run() begins the shutdown if nobody has, which is a Begin just before this step.
Join(o) == /\ st[o] = "idle" /\ phase # "ready"
           /\ st' = [st EXCEPT ![o] = IF told THEN "fulfilled" ELSE "waiting"]
           /\ got' = [got EXCEPT ![o] = IF told THEN report ELSE Nothing]
           /\ IF Bug = "beginAgain"
              THEN starts' = [c \in Components |-> starts[c] + IF c \in Members(stage) THEN 1 ELSE 0]
              ELSE UNCHANGED starts
           /\ UNCHANGED <<phase, stage, stop, cancel, erred, noted, report, final, told>>

\* Telling the callers can run abort listeners first, so it is a later action and others interleave.
Tell == /\ report # Nothing /\ ~told
        /\ told' = TRUE
        /\ LET waiting == {o \in Callers : st[o] = "waiting"}
               mine == IF Bug = "tellOne" /\ waiting # {} THEN {CHOOSE o \in waiting : TRUE} ELSE waiting
           IN /\ st' = [o \in Callers |-> IF o \in mine THEN "fulfilled" ELSE st[o]]
              /\ got' = [o \in Callers |-> IF o \in mine THEN report ELSE got[o]]
        /\ UNCHANGED <<phase, stage, stop, cancel, starts, erred, noted, report, final>>

Interrupt(o) == /\ st[o] = "waiting"
                /\ st' = [st EXCEPT ![o] = "interrupted"]
                /\ IF Bug = "interruptCancels" /\ phase = "stopping"
                   THEN /\ phase' = "cancelling"
                        /\ cancel' = [c \in Components |-> IF stop[c] = "running" THEN "running" ELSE cancel[c]]
                   ELSE UNCHANGED <<phase, cancel>>
                /\ UNCHANGED <<stage, stop, starts, erred, noted, report, final, told, got>>

Leave(o) == /\ st[o] \in {"fulfilled", "interrupted"}
            /\ st' = [st EXCEPT ![o] = "idle"]
            /\ got' = [got EXCEPT ![o] = Nothing]
            /\ UNCHANGED <<phase, stage, stop, cancel, starts, erred, noted, report, final, told>>

-----------------------------------------------------------------------------
Next == \/ Begin \/ GraceEnds \/ WaitEnds \/ Tell
        \/ \E c \in Components, call \in {"stop", "cancel"}, fails \in BOOLEAN : End(c, call, fails)
        \/ \E o \in Callers : Join(o) \/ Interrupt(o) \/ Leave(o)

\* Timers fire. Nothing obliges a component to finish, so that it does is an assumption of Completes alone.
Fairness == WF_vars(GraceEnds) /\ WF_vars(WaitEnds) /\ WF_vars(Tell)

Spec == Init /\ [][Next]_vars /\ Fairness

-----------------------------------------------------------------------------
\* Safety

ReportOf(r) == /\ r.kind \in {"none", "incomplete", "complete"}
               /\ r.running \subseteq Components /\ r.unstarted \subseteq Components
               /\ r.failures \subseteq Components \X {"stop", "cancel"}

TypeOK == /\ phase \in Phases
          /\ stage \in 0..4
          /\ stop \in [Components -> CallStates]
          /\ cancel \in [Components -> CallStates]
          /\ starts \in [Components -> 0..2]
          /\ ReportOf(report) /\ ReportOf(final)
          /\ told \in BOOLEAN
          /\ st \in [Callers -> {"idle", "waiting", "fulfilled", "interrupted"}]
          /\ \A o \in Callers : ReportOf(got[o])

\* A component is told to stop only once nothing in an earlier stage is running or has yet to run.
InOrder == \A c \in Components : stop[c] # "none" =>
  \A d \in Components : StageOf(d) < StageOf(c) => stop[d] = "done" /\ d \notin Busy

\* However many callers there are, each component is told to stop once.
Once == \A c \in Components : starts[c] = IF stop[c] = "none" THEN 0 ELSE 1

\* Nobody is asked to cancel within the grace period, and everybody still running is after it.
CancelledAfterGrace ==
  /\ phase \in {"ready", "stopping"} => \A c \in Components : cancel[c] = "none"
  /\ Expired => \A c \in Components : stop[c] = "running" => cancel[c] # "none"

\* The shutdown is complete exactly when it has its final report, and then every component has finished.
CompleteHasReport == phase = "complete" <=> final # Nothing
CompleteIsFinished == final # Nothing => Busy = {} /\ Unstarted = {}

\* Every failure is collected, including those that came after an incomplete report.
Collected == final # Nothing => final.failures = erred

\* A report names everything that was left at that moment, and never changes.
Accurate == [][report = Nothing /\ report' # Nothing =>
  /\ report'.running = Busy' /\ report'.unstarted = Unstarted' /\ report'.failures = erred']_vars
ReportStands == [][report # Nothing => report' = report]_vars

\* Every caller receives the same report.
SameReport == \A o \in Callers : st[o] = "fulfilled" => got[o] = report /\ report # Nothing

\* Interrupting a caller changes neither the shutdown nor another wait.
Independence ==
  [][\A o \in Callers : st[o] = "waiting" /\ st'[o] = "interrupted" =>
       /\ UNCHANGED <<phase, stage, stop, cancel, starts, noted, report, final>>
       /\ \A p \in Callers \ {o} : st'[p] = st[p]]_vars

-----------------------------------------------------------------------------
\* Liveness

\* Every wait ends, even if a component never finishes.
Served == \A o \in Callers : st[o] = "waiting" ~> st[o] # "waiting"

\* If no component keeps running for ever, the shutdown completes, with or without an earlier report.
Completes == [](phase # "ready" => (<>[](Busy # {}) \/ <>(phase = "complete")))
=============================================================================
