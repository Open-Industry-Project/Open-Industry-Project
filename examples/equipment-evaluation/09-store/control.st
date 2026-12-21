VAR_INPUT
    FaultCode : INT;
    X1, X2, Y, TrimM, Z : REAL;
    Holding, OnFork, AtDock, LowA, LowB, HighA, HighB, InRack, ClearRack, NearRack : BOOL;
END_VAR
VAR_OUTPUT
    Travel, TravelFar, HighShelf, LiftOff, InsertFork, Latch, ZLimitBroken, Trip, Finished : BOOL;
    Phase, Stored, Retrieved : INT;
END_VAR
VAR
    Prev, Age : INT;
    Upper, Far, Occupied, Aligned, Parked : BOOL;
END_VAR
IF Prev <> Phase THEN Age := 0; END_IF;
Prev := Phase;
Age := Age + 1;
ZLimitBroken := FaultCode = 2;
Upper := Retrieved = 0;
Far := NOT Upper;
Occupied := (Upper AND HighA) OR (Far AND LowB) OR FaultCode = 1;
Aligned := X1 > 0.999 AND ((Far AND X2 > 0.999) OR (Upper AND Y > 0.799));
Parked := X1 < 0.001 AND X2 < 0.001 AND Y < 0.001;
IF Age > 210 AND NOT Finished THEN Trip := TRUE; END_IF;
IF NOT Trip THEN
    CASE Phase OF
        0: IF Occupied THEN Trip := TRUE;
           ELSIF Age > 20 AND AtDock AND OnFork THEN Phase := 1; END_IF;
        1: IF Age > 10 AND Holding THEN Phase := 2; END_IF;
        2: IF TrimM > 0.059 THEN Phase := 3; END_IF;
        3: IF Aligned AND OnFork AND NOT Occupied THEN Phase := 4; END_IF;
        4: IF InRack THEN Phase := 5; END_IF;
        5: IF TrimM < 0.001 THEN Phase := 6; END_IF;
        6: IF Age > 15 AND Occupied THEN Phase := 7; Stored := Stored + 1; END_IF;
        7: IF ClearRack AND NOT OnFork THEN Phase := 8; END_IF;
        8: IF Parked AND Occupied THEN Phase := 9; END_IF;
        9: IF Aligned AND Occupied THEN Phase := 10; END_IF;
        10: IF InRack AND OnFork THEN Phase := 11; END_IF;
        11: IF Age > 10 AND Holding THEN Phase := 12; END_IF;
        12: IF TrimM > 0.059 THEN Phase := 13; END_IF;
        13: IF ClearRack AND NOT Occupied AND OnFork THEN Phase := 14; END_IF;
        14: IF Parked THEN Phase := 15; END_IF;
        15: IF TrimM < 0.001 AND AtDock THEN Phase := 16; END_IF;
        16: IF Age > 15 THEN
            Retrieved := Retrieved + 1;
            IF Retrieved = 2 THEN Finished := TRUE; Phase := 17; ELSE Phase := 0; END_IF;
        END_IF;
    END_CASE;
    Latch := (Phase >= 1 AND Phase <= 5) OR (Phase >= 11 AND Phase <= 15);
    LiftOff := (Phase >= 2 AND Phase <= 4) OR (Phase >= 12 AND Phase <= 14);
    Travel := (Phase >= 3 AND Phase <= 7) OR (Phase >= 9 AND Phase <= 13);
    TravelFar := Travel AND Far;
    HighShelf := Travel AND Upper;
    InsertFork := (Phase >= 4 AND Phase <= 6) OR (Phase >= 10 AND Phase <= 12);
END_IF;
