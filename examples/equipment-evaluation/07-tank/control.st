VAR_INPUT
    FaultCode : INT;
    ProbeC, BathC, PowerKW : REAL;
    HighLimit, Warm : BOOL;
END_VAR
VAR_OUTPUT
    Heater : REAL;
    ElementOpen, ProbeFrozen, Trip, AtSetpoint : BOOL;
END_VAR
VAR
    Prev, Err, Integral, U, Slope : REAL;
    Ticks : DINT;
END_VAR
Ticks := Ticks + 1;
ElementOpen := FaultCode = 1;
ProbeFrozen := FaultCode = 2;
IF HighLimit OR (Ticks > 2000 AND Heater > 0.5 AND PowerKW < 0.1) THEN Trip := TRUE; END_IF;
(* 10 ms scan. Derivative on measurement avoids a kick from setpoint changes. *)
Err := 45.0 - ProbeC;
IF Ticks > 1 THEN Slope := (ProbeC - Prev) / 0.01; END_IF;
Prev := ProbeC;
U := 0.28 * Err + Integral - 0.18 * Slope;
IF Trip THEN
    Heater := 0.0;
    Integral := 0.0;
ELSE
    IF (U < 1.0 OR Err < 0.0) AND (U > 0.0 OR Err > 0.0) THEN
        Integral := Integral + 0.015 * Err * 0.01;
    END_IF;
    Heater := LIMIT(0.0, U, 1.0);
END_IF;
AtSetpoint := ABS(Err) < 0.1 AND NOT Trip;
