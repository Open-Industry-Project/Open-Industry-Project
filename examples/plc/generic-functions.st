FUNCTION InBand : BOOL
VAR_INPUT
  reading, low, high : ANY_NUM;
END_VAR
InBand := (reading >= low) AND (reading <= high);
END_FUNCTION

VAR
  count : UINT := 12;
  speed : LREAL := 1.25;
  countOK, speedOK : BOOL;
END_VAR
countOK := InBand(count, 10, 20);
speedOK := InBand(reading := speed, high := 1.2, low := 0.5);
