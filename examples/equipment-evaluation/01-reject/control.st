VAR_INPUT
    FaultCode : INT;
    AtReject, AirOK, Retracted, Extended, RejectFault, OnShoe : BOOL;
    Blocked : BOOL;
    StrokeM, CaseKg, TargetM : REAL;
END_VAR
VAR_OUTPUT
    Solenoid, ReedBroken, Tripped, Complete, ContactSeen : BOOL;
    AirBar : REAL;
    Stage : INT;
END_VAR
AirBar := 5.5;
IF FaultCode = 1 THEN AirBar := 2.0; END_IF;
IF FaultCode = 3 THEN AirBar := 4.1; END_IF;
ReedBroken := FaultCode = 2;
IF Stage > 0 AND (RejectFault OR NOT AirOK) THEN Tripped := TRUE; END_IF;
IF Stage = 1 AND OnShoe THEN ContactSeen := TRUE; END_IF;
CASE Stage OF
    0: IF AirOK AND AtReject AND Retracted THEN Stage := 1; END_IF;
    1: IF Extended THEN
           IF ContactSeen THEN Stage := 2; ELSE Tripped := TRUE; END_IF;
       END_IF;
    2: IF Retracted THEN Complete := TRUE; Stage := 3; END_IF;
END_CASE;
Solenoid := Stage = 1 AND NOT Tripped;
