VAR_INPUT
    FaultCode, Pocket : INT;
    Locked, ClearOfHome, InPosition : BOOL;
    AngleDeg, AngleRad : REAL;
END_VAR
VAR_OUTPUT
    DetentBroken, IndexTimeout, Done : BOOL;
    TargetRad : REAL;
    Target, Visits : INT;
END_VAR
VAR
    WaitScans : INT;
    Returning : BOOL;
END_VAR
DetentBroken := FaultCode = 2 AND Target > 0;
IF NOT Done AND NOT IndexTimeout THEN
    WaitScans := WaitScans + 1;
    IF Locked AND Pocket = Target THEN
        Visits := Visits + 1;
        WaitScans := 0;
        IF Target = 3 THEN Returning := TRUE; END_IF;
        IF Returning THEN
            IF Target = 0 THEN Done := TRUE; ELSE Target := Target - 1; END_IF;
        ELSE Target := Target + 1;
        END_IF;
    ELSIF WaitScans > 240 THEN IndexTimeout := TRUE;
    END_IF;
END_IF;
IF FaultCode <> 1 THEN TargetRad := INT_TO_REAL(Target) * 1.570796326795; END_IF;
