VAR_INPUT
    FaultCode, Shipped : INT;
    Verified : DINT;
    Centered, CasesPresent, HasFilm, AtExit, Settled, WeightOK, Inspected : BOOL;
    Wrapping, Wrapped, ScaleRunning : BOOL;
    GrossKg, FeedM, ExitM : REAL;
END_VAR
VAR_OUTPUT
    BeltRun, WrapStart, WrapEnable, Blind, Trip, Finished : BOOL;
    Phase, Packed : INT;
    LastKg : REAL;
END_VAR
VAR Age, Prev : INT; END_VAR
Blind := FaultCode = 2;
WrapEnable := FaultCode <> 1 AND NOT Trip;
IF Phase <> Prev THEN Age := 0; END_IF;
Prev := Phase;
Age := Age + 1;
IF Age > 1800 AND NOT Finished THEN Trip := TRUE; END_IF;
IF NOT Trip THEN
    CASE Phase OF
        0: IF Centered THEN Phase := 1; END_IF;
        1: IF Settled THEN
               LastKg := GrossKg;
               IF WeightOK THEN Phase := 2; ELSE Trip := TRUE; END_IF;
           ELSIF Age > 120 THEN Trip := TRUE; END_IF;
        2: IF Wrapping THEN Phase := 3; ELSIF Age > 75 THEN Trip := TRUE; END_IF;
        3: IF Wrapped AND NOT Wrapping THEN Packed := Packed + 1; Phase := 4; END_IF;
        4: IF AtExit THEN Phase := 5; END_IF;
        5: IF Inspected AND Verified = Packed THEN Phase := 6;
           ELSIF Age > 8 THEN Trip := TRUE; END_IF;
        6: IF Shipped = Packed THEN
               IF Shipped = 2 THEN Finished := TRUE; Phase := 7; ELSE Phase := 0; END_IF;
           END_IF;
    END_CASE;
END_IF;
WrapStart := Phase = 2 AND NOT Trip;
BeltRun := (Phase = 0 OR (Phase >= 4 AND Phase <= 6)) AND NOT Trip;
