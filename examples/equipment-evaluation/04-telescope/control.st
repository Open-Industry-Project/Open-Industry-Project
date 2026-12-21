VAR_INPUT
    FaultCode : INT;
    Docked, AtTip, Received, SlowZone : BOOL;
    BoomM, TravelM, BoomBeltM : REAL;
END_VAR
VAR_OUTPUT
    ExtendBoom, BeltRun, BoomRun, BrokenLimit, Trip, PassedTip, Delivered : BOOL;
END_VAR
VAR Ticks : INT; END_VAR
Ticks := Ticks + 1;
BrokenLimit := FaultCode = 2;
ExtendBoom := FaultCode <> 1 AND Ticks > 10 AND NOT Delivered;
IF NOT Delivered AND ((Ticks > 250 AND NOT Docked) OR Ticks > 750) THEN Trip := TRUE; END_IF;
IF AtTip THEN PassedTip := TRUE; END_IF;
IF PassedTip AND Received THEN Delivered := TRUE; END_IF;
BeltRun := Docked AND NOT Trip AND NOT PassedTip;
BoomRun := Docked AND NOT Trip AND NOT Delivered;
