PROGRAM StageCarton
VAR_INPUT
    StageEye, ReadyToReceive, TransferAccepted : BOOL;
    AutoFeed : BOOL := TRUE;
    Supplied : DINT;
END_VAR
VAR_OUTPUT
    ProductAvailable, TransferRequest : BOOL;
    Feed, RunBelt, Waiting : BOOL;
    Released : DINT;
END_VAR
VAR
    Sending : BOOL;
END_VAR

(* Hold the request through acceptance, even after the receiver reserves its lane. *)
ProductAvailable := StageEye;
TransferRequest := StageEye AND (ReadyToReceive OR TransferRequest);
IF TransferRequest AND TransferAccepted THEN
    Sending := TRUE;
END_IF;
IF Sending AND NOT StageEye THEN
    Sending := FALSE;
    Released := Released + 1;
END_IF;

(* Ask for one carton and wait for the dispenser to count it. *)
Feed := AutoFeed AND (Supplied = Released);
Waiting := StageEye AND NOT Sending;
RunBelt := NOT Waiting;
END_PROGRAM
