PROGRAM ReceiveCarton
VAR_INPUT
    ProductAvailable, TransferRequest : BOOL;
    ExitEye, Hold : BOOL;
    Discharged : INT;
END_VAR
VAR_OUTPUT
    ReadyToReceive, TransferAccepted : BOOL;
    RunBelt, Blocked, Busy : BOOL;
END_VAR
VAR
    LastCount : INT;
END_VAR

(* Reserve the lane until the discharge counter confirms removal. *)
IF Discharged <> LastCount THEN
    Busy := FALSE;
    LastCount := Discharged;
END_IF;
IF ProductAvailable AND TransferRequest AND ReadyToReceive THEN
    Busy := TRUE;
    TransferAccepted := TRUE;
END_IF;
IF NOT TransferRequest THEN
    TransferAccepted := FALSE;
END_IF;

(* HOLD parks a carton at the exit, clear of the upstream belt. *)
Blocked := Hold AND ExitEye;
RunBelt := NOT Blocked;
ReadyToReceive := NOT (Busy OR Hold OR ExitEye);
END_PROGRAM
