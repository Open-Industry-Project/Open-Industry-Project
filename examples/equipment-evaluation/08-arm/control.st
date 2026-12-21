VAR_INPUT
    FaultCode : INT;
    Q1, Q2, Q3, Q4, Q5, Q6 : REAL;
    ToolEye, Holding, PickLost, LiftClear, AtPlace : BOOL;
END_VAR
VAR_OUTPUT
    TurnBase, Shoulder, Elbow, RollTool, PitchTool, SpinTool, Suction, Trip, Placed : BOOL;
    Phase : INT;
END_VAR
VAR Ticks : INT; END_VAR
Ticks := Ticks + 1;
IF Phase >= 1 AND Phase <= 3 AND (PickLost OR NOT Holding OR (Q2 > 0.4 AND NOT ToolEye)) THEN Trip := TRUE; END_IF;
IF NOT Trip THEN
    CASE Phase OF
        0: IF Ticks > 30 AND ToolEye THEN Phase := 1; END_IF;
        1: IF LiftClear AND Q2 >= 0.599 THEN Phase := 2; END_IF;
        2: IF AtPlace AND Q6 > 1.199 THEN Phase := 3; END_IF;
        3: IF Q2 < 0.001 AND ToolEye THEN Phase := 4; Placed := TRUE; END_IF;
        4: IF Q2 > 0.599 THEN Phase := 5; END_IF;
        5: IF Q4 > 0.449 AND Q5 > 0.359 AND Q6 > 1.199 THEN Phase := 6; END_IF;
        6: IF Q1 < 0.001 AND Q6 < 0.001 THEN Phase := 7; END_IF;
    END_CASE;
    Shoulder := (Phase = 1 AND Holding) OR Phase = 2 OR Phase >= 4;
    Elbow := Shoulder;
    TurnBase := Phase >= 2 AND Phase <= 5;
    RollTool := Phase = 5;
    PitchTool := RollTool;
    SpinTool := Phase >= 2 AND Phase <= 5;
    Suction := Ticks >= 15 AND Phase <= 3 AND FaultCode <> 1 AND NOT (FaultCode = 2 AND Phase = 2);
ELSE
    TurnBase := FALSE;
    SpinTool := FALSE;
    Suction := FALSE;
END_IF;
