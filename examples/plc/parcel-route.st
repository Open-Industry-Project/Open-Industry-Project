(* Weigh a parcel, route it and count it once until it leaves the scale. *)
FUNCTION Weigh : BOOL
VAR_INPUT mass : DINT; END_VAR
VAR_OUTPUT room : DINT; END_VAR
room := 800 - mass;
Weigh := (mass > 0) AND (room >= 0);
END_FUNCTION

FUNCTION_BLOCK Scale
VAR_INPUT grams : DINT; END_VAR
VAR_OUTPUT withinLimit : BOOL; remaining : DINT; END_VAR
FBD
  withinLimit := Weigh(mass := grams, room => remaining);
END_FBD
END_FUNCTION_BLOCK

FUNCTION_BLOCK Route
VAR_INPUT occupied, good : BOOL; END_VAR
VAR_OUTPUT straight, divert : BOOL; END_VAR
LADDER
  |occupied| |good| (straight);
  |occupied| |/good| (divert);
END_LADDER
END_FUNCTION_BLOCK

FUNCTION_BLOCK Tally
VAR_INPUT straight, divert : BOOL; END_VAR
VAR_OUTPUT accepted, rejected : DINT; END_VAR
INITIAL_STEP Waiting : END_STEP
STEP Passing : CountPass(P1); END_STEP
STEP Diverting : CountDivert(P1); END_STEP
TRANSITION FROM Waiting TO Passing := straight; END_TRANSITION
TRANSITION FROM Waiting TO Diverting := divert; END_TRANSITION
TRANSITION FROM Passing TO Waiting := NOT (straight OR divert); END_TRANSITION
TRANSITION FROM Diverting TO Waiting := NOT (straight OR divert); END_TRANSITION
ACTION CountPass : accepted := accepted + 1; END_ACTION
ACTION CountDivert : rejected := rejected + 1; END_ACTION
END_FUNCTION_BLOCK

VAR_INPUT Present : BOOL := TRUE; Weight : DINT := 750; END_VAR
VAR_OUTPUT Margin : DINT; Forward, Reject : BOOL; Passed, Diverted : DINT; END_VAR
VAR station : Scale; gate : Route; totals : Tally; END_VAR
station(grams := Weight, remaining => Margin);
gate(occupied := Present, good := station.withinLimit, straight => Forward, divert => Reject);
totals(straight := Forward, divert := Reject, accepted => Passed, rejected => Diverted);
ASSERT(NOT (Forward AND Reject));
