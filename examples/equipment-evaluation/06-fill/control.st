VAR_INPUT
    FaultCode : INT;
    Container, Overfill, Closed, Eligible, UpdateMass : BOOL;
    Liters, FlowLps, SpilledL, ProductKg, DemandKg, ScaleKg : REAL;
END_VAR
VAR_OUTPUT
    Valve, ValveStuck, Clogged, Filled, Trip : BOOL;
    SupplyBar : REAL;
END_VAR
VAR Ticks : INT; Started : BOOL; END_VAR
SupplyBar := 2.0;
ValveStuck := FaultCode = 1;
Clogged := FaultCode = 2;
IF Container THEN
    Ticks := Ticks + 1;
ELSE
    Ticks := 0;
    Started := FALSE;
    Filled := FALSE;
END_IF;
IF Ticks > 20 AND Container AND Eligible AND Liters < 0.486 THEN Started := TRUE; END_IF;
IF Overfill OR SpilledL > 0.0 OR (Ticks > 70 AND Liters < 0.03) THEN Trip := TRUE; END_IF;
Valve := Started AND Container AND Liters < 0.486 AND NOT Trip;
IF Started AND NOT Valve AND Closed AND Liters >= 0.49 AND Liters <= 0.51 AND ABS(ScaleKg - DemandKg) < 0.002 THEN Filled := TRUE; END_IF;
