VAR_INPUT
    FaultCode : INT;
    LiftRad, LiftKg, DeckM : REAL;
    UpperLimit, LowerLimit, Overload, AboveGuard : BOOL;
END_VAR
VAR_OUTPUT
    RaiseLift, TopBroken, Trip, Returned, Derated : BOOL;
    Phase : INT;
END_VAR
VAR Ticks : INT; END_VAR
Derated := FaultCode = 1;
TopBroken := FaultCode = 2;
Ticks := Ticks + 1;
CASE Phase OF
    0: IF Ticks > 50 AND LowerLimit AND NOT Trip THEN
           IF Overload THEN Trip := TRUE; ELSE Phase := 1; END_IF;
       END_IF;
    1: IF UpperLimit THEN Phase := 2;
       ELSIF Ticks > 280 THEN Trip := TRUE; Phase := 3; END_IF;
    2: IF Ticks > 350 THEN Phase := 3; END_IF;
    3: IF LowerLimit THEN Returned := TRUE; Phase := 4; END_IF;
END_CASE;
RaiseLift := Phase = 1 OR Phase = 2;
