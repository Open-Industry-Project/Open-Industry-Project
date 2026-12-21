TYPE
  Samples : ARRAY[-1..1] OF INT;
  CountLimit : INT (0..3);
END_TYPE

FUNCTION CountHeavy : INT
VAR_IN_OUT weights : ARRAY[*] OF INT; END_VAR
VAR_INPUT threshold : INT; END_VAR
VAR i : DINT; END_VAR
FOR i := LOWER_BOUND(weights, 1) TO UPPER_BOUND(weights, 1) DO
  IF weights[i] > threshold THEN
    CountHeavy := CountHeavy + 1;
  END_IF;
END_FOR;
END_FUNCTION

PROGRAM Weigh
VAR_OUTPUT batch : Samples; END_VAR
VAR extra : INT; END_VAR
batch[-1] := 600;
batch[0] := 850;
batch[1] := 900 + extra;
END_PROGRAM

PROGRAM Inspect
VAR_INPUT batch : Samples; allowed : CountLimit; END_VAR
VAR_OUTPUT heavy : INT; divert : BOOL; END_VAR
VAR threshold : INT; END_VAR
heavy := CountHeavy(weights := batch, threshold := threshold);
divert := heavy > allowed;
END_PROGRAM

CONFIGURATION ParcelCheck
  RESOURCE CPU ON PLC
    TASK Cycle(INTERVAL := T#10ms, PRIORITY := 1);
    PROGRAM Scale WITH Cycle : Weigh;
    PROGRAM Sorter WITH Cycle : Inspect(batch := Scale.batch, allowed := 1);
  END_RESOURCE
  VAR_ACCESS
    ExtraGrams : CPU.Scale.extra : INT READ_WRITE;
    HeavyCount : CPU.Sorter.heavy : INT READ_ONLY;
    DivertBatch : CPU.Sorter.divert : BOOL READ_ONLY;
  END_VAR
  VAR_CONFIG
    CPU.Sorter.threshold : INT := 800;
  END_VAR
END_CONFIGURATION
