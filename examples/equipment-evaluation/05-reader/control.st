VAR_INPUT
    FaultCode : INT;
    Printed : STRING[24];
    Barcode, Reads, Made, Decisions, RadioID, RawID : DINT;
    ScanPulse, Match, Mismatch, NoRead, InField, RF, Accepted, Verified : BOOL;
    TravelM : REAL;
END_VAR
VAR_OUTPUT
    BeltRun, Spawn, NoCarrier, NewCode : BOOL;
    Optical, Good, Wrong, Missed, Confirmed : DINT;
    LastLabel : STRING[24];
END_VAR
VAR Seen : DINT; PrevVerified : BOOL; END_VAR
IF Verified AND NOT PrevVerified THEN Confirmed := Confirmed + 1; END_IF;
PrevVerified := Verified;
BeltRun := Decisions < 3 OR InField;
Spawn := Made < 3;
NoCarrier := FaultCode = 1;
NewCode := ScanPulse AND FaultCode <> 2;
Optical := Barcode;
IF NewCode THEN LastLabel := Printed; END_IF;
IF Decisions > Seen THEN
    Seen := Decisions;
    IF Match THEN Good := Good + 1; END_IF;
    IF Mismatch THEN Wrong := Wrong + 1; END_IF;
    IF NoRead THEN Missed := Missed + 1; END_IF;
END_IF;
