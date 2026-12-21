TYPE Reading : INT; END_TYPE

FUNCTION InBand : BOOL
VAR_INPUT
  sample, low, high : Reading;
END_VAR
InBand := (sample >= low) AND (sample <= high);
END_FUNCTION
