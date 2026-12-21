# Sequential Function Chart and Function Block Diagram

Choose **New** in the PLC organizer, then a Sequential Function Chart (SFC) or Function Block Diagram
(FBD) program or function block. A new program runs on the selected task. To run a function block,
declare an instance and call it. Open the POU's row to see the diagram, **Variables** for its declarations
and **Show as text** for its source.

Each diagram occupies a whole body. Programs and function blocks in the same project can use different
languages. The source is the document. An edit to a step or pin changes that text and uses the same undo
history as typing. In a folder, a chart is a `.sfc` file and a block diagram is a `.fbd` file.
The [Ladder Diagram](ladder.md) and Structured Text front ends share the compiler with both.

## Sequential Function Chart

The [gantry chart](../examples/plc/gantry.sfc) moves a box from A to B and back. Select a step to name it,
mark it as initial or choose its actions. Mark several steps as initial to start them together. To move
the starting point, mark the new step and select **Make this the only initial step**. Keep at least
one initial step. Select a transition to edit the endpoints and condition. When transitions share a
source, move the one to test first above the others. Select an action to edit its ST.

```iecst
VAR_INPUT Start, Stop : BOOL; END_VAR
VAR_OUTPUT Motor : BOOL; END_VAR
INITIAL_STEP Idle : Rest(N); END_STEP
STEP Running : Drive(N); END_STEP
TRANSITION FROM Idle TO Running := Start AND NOT Stop; END_TRANSITION
TRANSITION FROM Running TO Idle := Stop; END_TRANSITION
ACTION Rest : Motor := FALSE; END_ACTION
ACTION Drive : Motor := TRUE; END_ACTION
```

### Parallel steps

Select several destinations in **To** to start them together. Select several sources in **From**
to wait for all of them. In the [packing example](../examples/plc/parallel.sfc), a carton arrives
one second before its label. Both stations must finish before packing can begin.

```iecst
INITIAL_STEP Feed : Convey(P1); RecordCarton(D, FeedDelay); END_STEP
INITIAL_STEP PrintLabel : Print(P1); RecordLabel(D, PrintDelay); END_STEP
TRANSITION FROM Feed TO CartonReady := NOT Feeding; END_TRANSITION
TRANSITION FROM PrintLabel TO LabelReady := NOT Printing; END_TRANSITION
TRANSITION FROM (CartonReady, LabelReady) TO Pack := TRUE; END_TRANSITION
TRANSITION FROM Pack TO (Feed, PrintLabel) := Pack.T >= T#1s; END_TRANSITION
```

Each program or function block instance keeps its own chart state. A function or method cannot hold a
chart. These are the simulator's rules for one call.

1. On the first call, activate every initial step and run the requested actions. A restart clears stored actions
   and timers and repeats this call.
2. On later calls, test transitions in source order using the steps active at the start of the call.
   A condition is tested only if all its sources are active and no earlier successful transition has
   used any of them. Independent transitions can fire together. The chart distinguishes skipped
   conditions from false conditions.
3. Apply the exits and entries together. Each newly active step waits until the next call before
   taking an outgoing transition. A self-transition exits and re-enters the step. An additional
   incoming link to an already active step leaves its timer running unless that step also exits.
4. Update all action requests. Run each requested action once in definition order, even if several
   steps request it. Assignments persist until written again. In the first example, `Rest` turns the motor off.

In a condition or action, `Feed.X` reads whether `Feed` is active. `Feed.T` is a TIME value measured
from entry on the task clock. It starts at zero, includes the interval between calls and holds the
last elapsed time on exit. Conditions see the state before transitions and actions see it afterwards.
These two fields are read-only and local to the chart. The live view shows the active steps,
elapsed time and which actions ran.

### Action qualifiers

Select the step, choose an action, then choose its qualifier. For a timed qualifier, enter a
non-negative TIME literal such as `Warn(D, T#500ms);` or select a TIME variable such as
`Warn(D, DwellTime);`. You can also enter a field or array element such as `Settings.Delays[Row]`.

The simulator samples the duration on entry before running any actions. Changing the variable
during a cycle affects the next activation. A negative value read from a variable counts as zero.
A reset suppresses every request for that action on the current call and clears any stored requests
and pending delays. It leaves the variables written by the action alone.

| Qualifier | When the simulator runs the action |
|---|---|
| `N` or empty parentheses | While the step is active |
| `P`, `P1` | Once on entry |
| `P0` | Once on exit |
| `S` | While the step is active and on subsequent calls until reset |
| `R` | Reset the action without running it |
| `L` | While active and elapsed time is below the limit |
| `D` | While active once the delay has elapsed |
| `DS` | Store when the delay expires in the active step. An early exit cancels the delay |
| `SD` | Start a delay on entry, then run until reset even if the step has exited |
| `SL` | Run from entry until the limit or reset, even if the step has exited |

An outstanding `SD` or `SL` request keeps its original deadline on re-entry. The limit expires
on the first call at or after the deadline. The simulator treats `P` as `P1` and uses `P0` for explicit
exit work. Its action bodies only run on calls when requested.

## Function Block Diagram

The [jam detector](../examples/plc/jam.fbd) counts the time a sensor stays blocked while its belt is running.
Select a box to edit it. Connect an output to an input by clicking them in that order, or enter a variable,
literal or expression in the pin field. For a `VAR_IN_OUT` pin, enter a writable variable of the declared type.
A function can update this variable and return a separate result. Use the arrows beside a box to change its execution order.

```iecst
VAR_INPUT Eye, Run : BOOL; END_VAR
VAR_OUTPUT Alarm : BOOL; END_VAR
VAR Obstructed : BOOL; Delay : TON; END_VAR
FBD
  Obstructed := Eye AND Run;
  Delay(IN := Obstructed, PT := T#2s);
  Alarm := Delay.Q;
END_FBD
```

The `FBD` section is this project's text form. Each statement is one box. The outer operation of an
assignment supplies the box type. Calls name their instance and pins. The checker checks the expressions
and destination types as it does in ST. A named wire can feed several pins.

Boxes execute once in order from top to bottom. A read sees the most recent write, including one earlier
in the same call. Connect a later output to an earlier input to use its previous value. A dashed wire
marks feedback, including a box connected to itself. The jam detector reads the belt command before
updating it. Reordering the boxes can change which scan supplies a value. Live numbers are the values
at the end of a scan, so a later write may have changed the value since a box read it.

When a PLCopen file omits the order of boxes in a feedback loop, the importer keeps the relative
order of numbered boxes, respects dependencies between loops and uses XML order to break ties.
A single box feeding itself needs no ordering decision. For a multi-box proposal the editor shows
the proposed order and previous-scan connections before replacing the program. Cancel to keep the
current program, or accept and use the box arrows to adjust the order. Export to save the choice.
Try the [two-box feedback example](../examples/plc/feedback.xml).

Function block outputs keep their own state. For a function result the importer adds
a typed local variable such as `FbdWire1` and shows it in **Variables**. A new run starts with the
initial values of those variables. A stateless function cannot retain feedback between calls.

## Exchange and tests

Export **PLCopen XML** to keep editable diagrams. SFC uses steps, ST actions, conditions, selection
branches, simultaneous forks and joins, and jumps. FBD uses blocks, variables, connections and execution
order. Imported layout coordinates are discarded. The import notes identify conflicts in explicit
execution orders and feedback wires whose storage type cannot be determined. Check the notes and the program before running an imported project.

FBD, SFC and ladder imports follow a `connector` to every `continuation` with the same name in that
diagram. Names ignore case. A link can cross several named connections. The imported diagram and its
next XML export use direct wires. A missing or ambiguous driver or a loop of connector names leaves
the affected POU out with an explanation. Loops through actual SFC steps and FBD feedback boxes
still follow their language's execution rules. See [ladder networks](ladder.md#plcopen) for bridge handling.

Export **Structured Text** to get the executable logic, including each chart's private state and timers.
The [example tests](../src/plc/diagramPrograms.test.ts) compare the diagrams, the XML round trip and the
ST export with the corresponding ST programs after every scan.
