TYPE AXIS_STATE : (Disabled := 0, Standstill := 1, Homing := 2, DiscreteMotion := 3, ContinuousMotion := 4, SynchronizedMotion := 5, Stopping := 6, ErrorStop := 7); END_TYPE
TYPE MC_DIRECTION : (negative := -1, shortest := 0, positive := 1, current := 2, fastest := 3); END_TYPE
TYPE MC_BUFFER_MODE : (Aborting := 0, Buffered := 1, BlendingLow := 2, BlendingPrevious := 3, BlendingNext := 4, BlendingHigh := 5); END_TYPE
TYPE AXIS_REF :
STRUCT
  Kernel : AXIS_KERNEL;
  State : AXIS_STATE;
  SetPosition : LREAL;
  SetVelocity : LREAL;
  ActualPosition : LREAL;
  ActualVelocity : LREAL;
  Error : BOOL;
  ErrorID : INT;
  LimitsEnabled : BOOL;
  LimitPositive : LREAL;
  LimitNegative : LREAL;
  LimitDeceleration : LREAL;
END_STRUCT
END_TYPE

FUNCTION AXIS_LibState : AXIS_STATE
VAR_INPUT
  code : INT;
END_VAR
CASE code OF
  1: AXIS_LibState := AXIS_STATE.Standstill;
  2: AXIS_LibState := AXIS_STATE.Homing;
  3: AXIS_LibState := AXIS_STATE.DiscreteMotion;
  4: AXIS_LibState := AXIS_STATE.ContinuousMotion;
  6: AXIS_LibState := AXIS_STATE.Stopping;
  7: AXIS_LibState := AXIS_STATE.ErrorStop;
ELSE
  AXIS_LibState := AXIS_STATE.Disabled;
END_CASE
END_FUNCTION

FUNCTION_BLOCK MC_Power
VAR_IN_OUT
  Axis : AXIS_REF;
END_VAR
VAR_INPUT
  Enable : BOOL;
  EnablePositive : BOOL := TRUE;
  EnableNegative : BOOL := TRUE;
END_VAR
VAR_OUTPUT
  Status : BOOL;
  Valid : BOOL;
  Error : BOOL;
  ErrorID : INT;
END_VAR
(* the axis is powered in the scan Enable is TRUE, and Status reads it that scan *)
IF Enable AND NOT (EnablePositive AND EnableNegative) THEN
  (* direction-restricted power: not modelled, said loudly; the axis stays unpowered *)
  IF Axis.Kernel.POWERED THEN
    Axis.Kernel(CMD := 2, LIMITS := Axis.LimitsEnabled, LIMITPOS := Axis.LimitPositive, LIMITNEG := Axis.LimitNegative, LIMITDEC := Axis.LimitDeceleration);
  ELSE
    Axis.Kernel(CMD := 0, LIMITS := Axis.LimitsEnabled, LIMITPOS := Axis.LimitPositive, LIMITNEG := Axis.LimitNegative, LIMITDEC := Axis.LimitDeceleration);
  END_IF
  Error := TRUE; ErrorID := 9;
ELSIF Enable THEN
  IF Axis.Kernel.POWERED THEN
    Axis.Kernel(CMD := 0, LIMITS := Axis.LimitsEnabled, LIMITPOS := Axis.LimitPositive, LIMITNEG := Axis.LimitNegative, LIMITDEC := Axis.LimitDeceleration);
  ELSE
    Axis.Kernel(CMD := 1, LIMITS := Axis.LimitsEnabled, LIMITPOS := Axis.LimitPositive, LIMITNEG := Axis.LimitNegative, LIMITDEC := Axis.LimitDeceleration);
  END_IF
  Error := FALSE; ErrorID := 0;
ELSE
  IF Axis.Kernel.POWERED THEN
    Axis.Kernel(CMD := 2, LIMITS := Axis.LimitsEnabled, LIMITPOS := Axis.LimitPositive, LIMITNEG := Axis.LimitNegative, LIMITDEC := Axis.LimitDeceleration);
  ELSE
    Axis.Kernel(CMD := 0, LIMITS := Axis.LimitsEnabled, LIMITPOS := Axis.LimitPositive, LIMITNEG := Axis.LimitNegative, LIMITDEC := Axis.LimitDeceleration);
  END_IF
  Error := FALSE; ErrorID := 0;
END_IF
Status := Axis.Kernel.POWERED;
Valid := Enable AND NOT Error;
Axis.State := AXIS_LibState(Axis.Kernel.STATE);
Axis.SetPosition := Axis.Kernel.X;
Axis.SetVelocity := Axis.Kernel.VEL;
Axis.ActualPosition := Axis.Kernel.X;
Axis.ActualVelocity := Axis.Kernel.VEL;
Axis.Error := Axis.Kernel.ERR <> 0;
Axis.ErrorID := Axis.Kernel.ERR;
END_FUNCTION_BLOCK

FUNCTION_BLOCK MC_MoveAbsolute
VAR_IN_OUT
  Axis : AXIS_REF;
END_VAR
VAR_INPUT
  Execute : BOOL;
  ContinuousUpdate : BOOL;
  Position : LREAL;
  Velocity : LREAL;
  Acceleration : LREAL;
  Deceleration : LREAL;
  Jerk : LREAL; (* accepted and ignored: every move is a trapezoid *)
  Direction : MC_DIRECTION := MC_DIRECTION.shortest;
  BufferMode : MC_BUFFER_MODE;
END_VAR
VAR_OUTPUT
  Done : BOOL;
  Busy : BOOL;
  Active : BOOL;
  CommandAborted : BOOL;
  Error : BOOL;
  ErrorID : INT;
END_VAR
VAR
  prevExecute : BOOL;
  id : DINT;
END_VAR
(* a finished command's outputs stay while Execute is held, and show for one scan when it is already low *)
IF NOT Execute AND (Done OR CommandAborted OR Error) THEN
  Done := FALSE; CommandAborted := FALSE; Error := FALSE; ErrorID := 0;
END_IF
IF Execute AND NOT prevExecute AND BufferMode > MC_BUFFER_MODE.Buffered THEN
  (* a Blending mode: not modelled, said loudly *)
  Axis.Kernel(CMD := 0, LIMITS := Axis.LimitsEnabled, LIMITPOS := Axis.LimitPositive, LIMITNEG := Axis.LimitNegative, LIMITDEC := Axis.LimitDeceleration);
  Done := FALSE; CommandAborted := FALSE; Busy := FALSE; Active := FALSE; id := 0;
  Error := TRUE; ErrorID := 8;
ELSIF Execute AND NOT prevExecute THEN
  Axis.Kernel(CMD := 3, P := Position, V := Velocity, A := Acceleration, D := Deceleration, BUF := BufferMode = MC_BUFFER_MODE.Buffered, LIMITS := Axis.LimitsEnabled, LIMITPOS := Axis.LimitPositive, LIMITNEG := Axis.LimitNegative, LIMITDEC := Axis.LimitDeceleration);
  id := Axis.Kernel.CMDID;
  Done := FALSE; CommandAborted := FALSE; Error := FALSE; ErrorID := 0;
  IF id < 0 THEN
    Error := TRUE; ErrorID := DINT_TO_INT(-id); Busy := FALSE; Active := FALSE; id := 0;
  ELSE
    Busy := TRUE;
  END_IF
ELSE
  Axis.Kernel(CMD := 0, LIMITS := Axis.LimitsEnabled, LIMITPOS := Axis.LimitPositive, LIMITNEG := Axis.LimitNegative, LIMITDEC := Axis.LimitDeceleration);
END_IF
prevExecute := Execute;
IF Busy THEN
  IF Axis.Kernel.DONECMD = id THEN
    Done := TRUE; Busy := FALSE; Active := FALSE;
  ELSIF Axis.Kernel.CURCMD = id THEN
    IF Axis.Kernel.STATE = 7 THEN
      Error := TRUE; ErrorID := Axis.Kernel.ERR; Busy := FALSE; Active := FALSE;
    ELSIF Axis.Kernel.STATE = 0 THEN
      (* the power went off under it *)
      CommandAborted := TRUE; Busy := FALSE; Active := FALSE;
    ELSE
      Active := TRUE;
    END_IF
  ELSIF id >= Axis.Kernel.QLO AND id <= Axis.Kernel.QHI THEN
    Active := FALSE; (* buffered: waiting its turn *)
  ELSE
    CommandAborted := TRUE; Busy := FALSE; Active := FALSE;
  END_IF
END_IF
Axis.State := AXIS_LibState(Axis.Kernel.STATE);
Axis.SetPosition := Axis.Kernel.X;
Axis.SetVelocity := Axis.Kernel.VEL;
Axis.ActualPosition := Axis.Kernel.X;
Axis.ActualVelocity := Axis.Kernel.VEL;
Axis.Error := Axis.Kernel.ERR <> 0;
Axis.ErrorID := Axis.Kernel.ERR;
END_FUNCTION_BLOCK

FUNCTION_BLOCK MC_MoveRelative
VAR_IN_OUT
  Axis : AXIS_REF;
END_VAR
VAR_INPUT
  Execute : BOOL;
  ContinuousUpdate : BOOL;
  Distance : LREAL;
  Velocity : LREAL;
  Acceleration : LREAL;
  Deceleration : LREAL;
  Jerk : LREAL; (* accepted and ignored: every move is a trapezoid *)
  BufferMode : MC_BUFFER_MODE;
END_VAR
VAR_OUTPUT
  Done : BOOL;
  Busy : BOOL;
  Active : BOOL;
  CommandAborted : BOOL;
  Error : BOOL;
  ErrorID : INT;
END_VAR
VAR
  prevExecute : BOOL;
  id : DINT;
END_VAR
(* a finished command's outputs stay while Execute is held, and show for one scan when it is already low *)
IF NOT Execute AND (Done OR CommandAborted OR Error) THEN
  Done := FALSE; CommandAborted := FALSE; Error := FALSE; ErrorID := 0;
END_IF
IF Execute AND NOT prevExecute AND BufferMode > MC_BUFFER_MODE.Buffered THEN
  (* a Blending mode: not modelled, said loudly *)
  Axis.Kernel(CMD := 0, LIMITS := Axis.LimitsEnabled, LIMITPOS := Axis.LimitPositive, LIMITNEG := Axis.LimitNegative, LIMITDEC := Axis.LimitDeceleration);
  Done := FALSE; CommandAborted := FALSE; Busy := FALSE; Active := FALSE; id := 0;
  Error := TRUE; ErrorID := 8;
ELSIF Execute AND NOT prevExecute THEN
  Axis.Kernel(CMD := 4, P := Distance, V := Velocity, A := Acceleration, D := Deceleration, BUF := BufferMode = MC_BUFFER_MODE.Buffered, LIMITS := Axis.LimitsEnabled, LIMITPOS := Axis.LimitPositive, LIMITNEG := Axis.LimitNegative, LIMITDEC := Axis.LimitDeceleration);
  id := Axis.Kernel.CMDID;
  Done := FALSE; CommandAborted := FALSE; Error := FALSE; ErrorID := 0;
  IF id < 0 THEN
    Error := TRUE; ErrorID := DINT_TO_INT(-id); Busy := FALSE; Active := FALSE; id := 0;
  ELSE
    Busy := TRUE;
  END_IF
ELSE
  Axis.Kernel(CMD := 0, LIMITS := Axis.LimitsEnabled, LIMITPOS := Axis.LimitPositive, LIMITNEG := Axis.LimitNegative, LIMITDEC := Axis.LimitDeceleration);
END_IF
prevExecute := Execute;
IF Busy THEN
  IF Axis.Kernel.DONECMD = id THEN
    Done := TRUE; Busy := FALSE; Active := FALSE;
  ELSIF Axis.Kernel.CURCMD = id THEN
    IF Axis.Kernel.STATE = 7 THEN
      Error := TRUE; ErrorID := Axis.Kernel.ERR; Busy := FALSE; Active := FALSE;
    ELSIF Axis.Kernel.STATE = 0 THEN
      (* the power went off under it *)
      CommandAborted := TRUE; Busy := FALSE; Active := FALSE;
    ELSE
      Active := TRUE;
    END_IF
  ELSIF id >= Axis.Kernel.QLO AND id <= Axis.Kernel.QHI THEN
    Active := FALSE; (* buffered: waiting its turn *)
  ELSE
    CommandAborted := TRUE; Busy := FALSE; Active := FALSE;
  END_IF
END_IF
Axis.State := AXIS_LibState(Axis.Kernel.STATE);
Axis.SetPosition := Axis.Kernel.X;
Axis.SetVelocity := Axis.Kernel.VEL;
Axis.ActualPosition := Axis.Kernel.X;
Axis.ActualVelocity := Axis.Kernel.VEL;
Axis.Error := Axis.Kernel.ERR <> 0;
Axis.ErrorID := Axis.Kernel.ERR;
END_FUNCTION_BLOCK

FUNCTION_BLOCK MC_Halt
VAR_IN_OUT
  Axis : AXIS_REF;
END_VAR
VAR_INPUT
  Execute : BOOL;
  Deceleration : LREAL;
  Jerk : LREAL; (* accepted and ignored *)
END_VAR
VAR_OUTPUT
  Done : BOOL;
  Busy : BOOL;
  Active : BOOL;
  CommandAborted : BOOL;
  Error : BOOL;
  ErrorID : INT;
END_VAR
VAR
  prevExecute : BOOL;
  id : DINT;
END_VAR
(* a finished command's outputs stay while Execute is held, and show for one scan when it is already low *)
IF NOT Execute AND (Done OR CommandAborted OR Error) THEN
  Done := FALSE; CommandAborted := FALSE; Error := FALSE; ErrorID := 0;
END_IF
IF Execute AND NOT prevExecute AND FALSE THEN
  (* a Blending mode: not modelled, said loudly *)
  Axis.Kernel(CMD := 0, LIMITS := Axis.LimitsEnabled, LIMITPOS := Axis.LimitPositive, LIMITNEG := Axis.LimitNegative, LIMITDEC := Axis.LimitDeceleration);
  Done := FALSE; CommandAborted := FALSE; Busy := FALSE; Active := FALSE; id := 0;
  Error := TRUE; ErrorID := 8;
ELSIF Execute AND NOT prevExecute THEN
  Axis.Kernel(CMD := 6, D := Deceleration, LIMITS := Axis.LimitsEnabled, LIMITPOS := Axis.LimitPositive, LIMITNEG := Axis.LimitNegative, LIMITDEC := Axis.LimitDeceleration);
  id := Axis.Kernel.CMDID;
  Done := FALSE; CommandAborted := FALSE; Error := FALSE; ErrorID := 0;
  IF id < 0 THEN
    Error := TRUE; ErrorID := DINT_TO_INT(-id); Busy := FALSE; Active := FALSE; id := 0;
  ELSE
    Busy := TRUE;
  END_IF
ELSE
  Axis.Kernel(CMD := 0, LIMITS := Axis.LimitsEnabled, LIMITPOS := Axis.LimitPositive, LIMITNEG := Axis.LimitNegative, LIMITDEC := Axis.LimitDeceleration);
END_IF
prevExecute := Execute;
IF Busy THEN
  IF Axis.Kernel.DONECMD = id THEN
    Done := TRUE; Busy := FALSE; Active := FALSE;
  ELSIF Axis.Kernel.CURCMD = id THEN
    IF Axis.Kernel.STATE = 7 THEN
      Error := TRUE; ErrorID := Axis.Kernel.ERR; Busy := FALSE; Active := FALSE;
    ELSIF Axis.Kernel.STATE = 0 THEN
      (* the power went off under it *)
      CommandAborted := TRUE; Busy := FALSE; Active := FALSE;
    ELSE
      Active := TRUE;
    END_IF
  ELSIF id >= Axis.Kernel.QLO AND id <= Axis.Kernel.QHI THEN
    Active := FALSE; (* buffered: waiting its turn *)
  ELSE
    CommandAborted := TRUE; Busy := FALSE; Active := FALSE;
  END_IF
END_IF
Axis.State := AXIS_LibState(Axis.Kernel.STATE);
Axis.SetPosition := Axis.Kernel.X;
Axis.SetVelocity := Axis.Kernel.VEL;
Axis.ActualPosition := Axis.Kernel.X;
Axis.ActualVelocity := Axis.Kernel.VEL;
Axis.Error := Axis.Kernel.ERR <> 0;
Axis.ErrorID := Axis.Kernel.ERR;
END_FUNCTION_BLOCK

FUNCTION_BLOCK MC_Home
VAR_IN_OUT
  Axis : AXIS_REF;
END_VAR
VAR_INPUT
  Execute : BOOL;
  Position : LREAL;
END_VAR
VAR_OUTPUT
  Done : BOOL;
  Busy : BOOL;
  Active : BOOL;
  CommandAborted : BOOL;
  Error : BOOL;
  ErrorID : INT;
END_VAR
VAR
  prevExecute : BOOL;
  id : DINT;
END_VAR
(* a finished command's outputs stay while Execute is held, and show for one scan when it is already low *)
IF NOT Execute AND (Done OR CommandAborted OR Error) THEN
  Done := FALSE; CommandAborted := FALSE; Error := FALSE; ErrorID := 0;
END_IF
IF Execute AND NOT prevExecute AND FALSE THEN
  (* a Blending mode: not modelled, said loudly *)
  Axis.Kernel(CMD := 0, LIMITS := Axis.LimitsEnabled, LIMITPOS := Axis.LimitPositive, LIMITNEG := Axis.LimitNegative, LIMITDEC := Axis.LimitDeceleration);
  Done := FALSE; CommandAborted := FALSE; Busy := FALSE; Active := FALSE; id := 0;
  Error := TRUE; ErrorID := 8;
ELSIF Execute AND NOT prevExecute THEN
  Axis.Kernel(CMD := 10, P := Position, LIMITS := Axis.LimitsEnabled, LIMITPOS := Axis.LimitPositive, LIMITNEG := Axis.LimitNegative, LIMITDEC := Axis.LimitDeceleration);
  id := Axis.Kernel.CMDID;
  Done := FALSE; CommandAborted := FALSE; Error := FALSE; ErrorID := 0;
  IF id < 0 THEN
    Error := TRUE; ErrorID := DINT_TO_INT(-id); Busy := FALSE; Active := FALSE; id := 0;
  ELSE
    Busy := TRUE;
  END_IF
ELSE
  Axis.Kernel(CMD := 0, LIMITS := Axis.LimitsEnabled, LIMITPOS := Axis.LimitPositive, LIMITNEG := Axis.LimitNegative, LIMITDEC := Axis.LimitDeceleration);
END_IF
prevExecute := Execute;
IF Busy THEN
  IF Axis.Kernel.DONECMD = id THEN
    Done := TRUE; Busy := FALSE; Active := FALSE;
  ELSIF Axis.Kernel.CURCMD = id THEN
    IF Axis.Kernel.STATE = 7 THEN
      Error := TRUE; ErrorID := Axis.Kernel.ERR; Busy := FALSE; Active := FALSE;
    ELSIF Axis.Kernel.STATE = 0 THEN
      (* the power went off under it *)
      CommandAborted := TRUE; Busy := FALSE; Active := FALSE;
    ELSE
      Active := TRUE;
    END_IF
  ELSIF id >= Axis.Kernel.QLO AND id <= Axis.Kernel.QHI THEN
    Active := FALSE; (* buffered: waiting its turn *)
  ELSE
    CommandAborted := TRUE; Busy := FALSE; Active := FALSE;
  END_IF
END_IF
Axis.State := AXIS_LibState(Axis.Kernel.STATE);
Axis.SetPosition := Axis.Kernel.X;
Axis.SetVelocity := Axis.Kernel.VEL;
Axis.ActualPosition := Axis.Kernel.X;
Axis.ActualVelocity := Axis.Kernel.VEL;
Axis.Error := Axis.Kernel.ERR <> 0;
Axis.ErrorID := Axis.Kernel.ERR;
END_FUNCTION_BLOCK


FUNCTION_BLOCK MC_MoveVelocity
VAR_IN_OUT
  Axis : AXIS_REF;
END_VAR
VAR_INPUT
  Execute : BOOL;
  ContinuousUpdate : BOOL;
  Velocity : LREAL;
  Acceleration : LREAL;
  Deceleration : LREAL;
  Jerk : LREAL; (* accepted and ignored *)
  Direction : MC_DIRECTION := MC_DIRECTION.positive;
  BufferMode : MC_BUFFER_MODE;
END_VAR
VAR_OUTPUT
  InVelocity : BOOL;
  Busy : BOOL;
  Active : BOOL;
  CommandAborted : BOOL;
  Error : BOOL;
  ErrorID : INT;
END_VAR
VAR
  prevExecute : BOOL;
  id : DINT;
  signed : LREAL;
END_VAR
(* InVelocity is a status, held while the move runs; only CommandAborted and Error clear with Execute *)
IF NOT Execute AND (CommandAborted OR Error) THEN
  CommandAborted := FALSE; Error := FALSE; ErrorID := 0;
END_IF
IF Execute AND NOT prevExecute AND BufferMode > MC_BUFFER_MODE.Buffered THEN
  (* a Blending mode: not modelled, said loudly *)
  Axis.Kernel(CMD := 0, LIMITS := Axis.LimitsEnabled, LIMITPOS := Axis.LimitPositive, LIMITNEG := Axis.LimitNegative, LIMITDEC := Axis.LimitDeceleration);
  InVelocity := FALSE; CommandAborted := FALSE; Busy := FALSE; Active := FALSE; id := 0;
  Error := TRUE; ErrorID := 8;
ELSIF Execute AND NOT prevExecute THEN
  IF Direction = MC_DIRECTION.negative THEN signed := -Velocity; ELSE signed := Velocity; END_IF
  Axis.Kernel(CMD := 5, V := signed, A := Acceleration, D := Deceleration, BUF := BufferMode = MC_BUFFER_MODE.Buffered, LIMITS := Axis.LimitsEnabled, LIMITPOS := Axis.LimitPositive, LIMITNEG := Axis.LimitNegative, LIMITDEC := Axis.LimitDeceleration);
  id := Axis.Kernel.CMDID;
  InVelocity := FALSE; CommandAborted := FALSE; Error := FALSE; ErrorID := 0;
  IF id < 0 THEN
    Error := TRUE; ErrorID := DINT_TO_INT(-id); Busy := FALSE; Active := FALSE; id := 0;
  ELSE
    Busy := TRUE;
  END_IF
ELSE
  Axis.Kernel(CMD := 0, LIMITS := Axis.LimitsEnabled, LIMITPOS := Axis.LimitPositive, LIMITNEG := Axis.LimitNegative, LIMITDEC := Axis.LimitDeceleration);
END_IF
prevExecute := Execute;
IF Busy THEN
  IF Axis.Kernel.CURCMD = id THEN
    IF Axis.Kernel.STATE = 7 THEN
      Error := TRUE; ErrorID := Axis.Kernel.ERR; Busy := FALSE; Active := FALSE; InVelocity := FALSE;
    ELSIF Axis.Kernel.STATE = 0 THEN
      CommandAborted := TRUE; Busy := FALSE; Active := FALSE; InVelocity := FALSE;
    ELSE
      Active := TRUE; InVelocity := Axis.Kernel.DONECMD = id;
    END_IF
  ELSIF id >= Axis.Kernel.QLO AND id <= Axis.Kernel.QHI THEN
    Active := FALSE; (* buffered: waiting its turn *)
  ELSIF Axis.Kernel.DONECMD = id AND NOT InVelocity THEN
    (* it reached its velocity this scan and a buffered command took over in the same scan: it shows InVelocity (it
       got there) and CommandAborted (it no longer has the axis) together for that one scan *)
    InVelocity := TRUE; CommandAborted := TRUE; Active := FALSE;
  ELSE
    CommandAborted := TRUE; Busy := FALSE; Active := FALSE; InVelocity := FALSE;
  END_IF
END_IF
Axis.State := AXIS_LibState(Axis.Kernel.STATE);
Axis.SetPosition := Axis.Kernel.X;
Axis.SetVelocity := Axis.Kernel.VEL;
Axis.ActualPosition := Axis.Kernel.X;
Axis.ActualVelocity := Axis.Kernel.VEL;
Axis.Error := Axis.Kernel.ERR <> 0;
Axis.ErrorID := Axis.Kernel.ERR;
END_FUNCTION_BLOCK

FUNCTION_BLOCK MC_Stop
VAR_IN_OUT
  Axis : AXIS_REF;
END_VAR
VAR_INPUT
  Execute : BOOL;
  Deceleration : LREAL;
  Jerk : LREAL; (* accepted and ignored *)
END_VAR
VAR_OUTPUT
  Done : BOOL;
  Busy : BOOL;
  Error : BOOL;
  ErrorID : INT;
END_VAR
VAR
  prevExecute : BOOL;
  id : DINT;
END_VAR
(* the axis stays Stopping while Execute is held; letting go returns it to Standstill *)
IF Execute AND NOT prevExecute THEN
  Axis.Kernel(CMD := 7, D := Deceleration, LIMITS := Axis.LimitsEnabled, LIMITPOS := Axis.LimitPositive, LIMITNEG := Axis.LimitNegative, LIMITDEC := Axis.LimitDeceleration);
  id := Axis.Kernel.CMDID;
  Done := FALSE; Error := FALSE; ErrorID := 0;
  IF id < 0 THEN
    Error := TRUE; ErrorID := DINT_TO_INT(-id); Busy := FALSE; id := 0;
  ELSE
    Busy := TRUE;
  END_IF
ELSIF NOT Execute AND prevExecute THEN
  IF id > 0 THEN
    Axis.Kernel(CMD := 8, LIMITS := Axis.LimitsEnabled, LIMITPOS := Axis.LimitPositive, LIMITNEG := Axis.LimitNegative, LIMITDEC := Axis.LimitDeceleration);
  ELSE
    Axis.Kernel(CMD := 0, LIMITS := Axis.LimitsEnabled, LIMITPOS := Axis.LimitPositive, LIMITNEG := Axis.LimitNegative, LIMITDEC := Axis.LimitDeceleration);
  END_IF
  Done := FALSE; Busy := FALSE; Error := FALSE; ErrorID := 0; id := 0;
ELSE
  Axis.Kernel(CMD := 0, LIMITS := Axis.LimitsEnabled, LIMITPOS := Axis.LimitPositive, LIMITNEG := Axis.LimitNegative, LIMITDEC := Axis.LimitDeceleration);
END_IF
prevExecute := Execute;
IF Busy AND Axis.Kernel.DONECMD = id THEN
  Done := TRUE; Busy := FALSE;
END_IF
Axis.State := AXIS_LibState(Axis.Kernel.STATE);
Axis.SetPosition := Axis.Kernel.X;
Axis.SetVelocity := Axis.Kernel.VEL;
Axis.ActualPosition := Axis.Kernel.X;
Axis.ActualVelocity := Axis.Kernel.VEL;
Axis.Error := Axis.Kernel.ERR <> 0;
Axis.ErrorID := Axis.Kernel.ERR;
END_FUNCTION_BLOCK

FUNCTION_BLOCK MC_Reset
VAR_IN_OUT
  Axis : AXIS_REF;
END_VAR
VAR_INPUT
  Execute : BOOL;
END_VAR
VAR_OUTPUT
  Done : BOOL;
  Busy : BOOL;
  Error : BOOL;
  ErrorID : INT;
END_VAR
VAR
  prevExecute : BOOL;
END_VAR
(* a reset waits (Busy) until the axis is still, then clears its ErrorStop *)
IF NOT Execute THEN
  Done := FALSE;
END_IF
IF Execute AND NOT prevExecute THEN
  Busy := TRUE; Done := FALSE;
END_IF
IF Busy THEN
  Axis.Kernel(CMD := 9, LIMITS := Axis.LimitsEnabled, LIMITPOS := Axis.LimitPositive, LIMITNEG := Axis.LimitNegative, LIMITDEC := Axis.LimitDeceleration);
  IF Axis.Kernel.CMDID >= 0 THEN
    Busy := FALSE; Done := TRUE;
  END_IF
ELSE
  Axis.Kernel(CMD := 0, LIMITS := Axis.LimitsEnabled, LIMITPOS := Axis.LimitPositive, LIMITNEG := Axis.LimitNegative, LIMITDEC := Axis.LimitDeceleration);
END_IF
prevExecute := Execute;
Axis.State := AXIS_LibState(Axis.Kernel.STATE);
Axis.SetPosition := Axis.Kernel.X;
Axis.SetVelocity := Axis.Kernel.VEL;
Axis.ActualPosition := Axis.Kernel.X;
Axis.ActualVelocity := Axis.Kernel.VEL;
Axis.Error := Axis.Kernel.ERR <> 0;
Axis.ErrorID := Axis.Kernel.ERR;
END_FUNCTION_BLOCK

FUNCTION_BLOCK MC_ReadActualPosition
VAR_IN_OUT
  Axis : AXIS_REF;
END_VAR
VAR_INPUT
  Enable : BOOL;
END_VAR
VAR_OUTPUT
  Valid : BOOL;
  Busy : BOOL;
  Error : BOOL;
  ErrorID : INT;
  Position : LREAL;
END_VAR
Axis.Kernel(CMD := 0, LIMITS := Axis.LimitsEnabled, LIMITPOS := Axis.LimitPositive, LIMITNEG := Axis.LimitNegative, LIMITDEC := Axis.LimitDeceleration);
Valid := Enable;
Busy := Enable;
IF Enable THEN Position := Axis.Kernel.X; END_IF
Axis.State := AXIS_LibState(Axis.Kernel.STATE);
Axis.SetPosition := Axis.Kernel.X;
Axis.SetVelocity := Axis.Kernel.VEL;
Axis.ActualPosition := Axis.Kernel.X;
Axis.ActualVelocity := Axis.Kernel.VEL;
Axis.Error := Axis.Kernel.ERR <> 0;
Axis.ErrorID := Axis.Kernel.ERR;
END_FUNCTION_BLOCK

FUNCTION_BLOCK MC_ReadActualVelocity
VAR_IN_OUT
  Axis : AXIS_REF;
END_VAR
VAR_INPUT
  Enable : BOOL;
END_VAR
VAR_OUTPUT
  Valid : BOOL;
  Busy : BOOL;
  Error : BOOL;
  ErrorID : INT;
  Velocity : LREAL;
END_VAR
Axis.Kernel(CMD := 0, LIMITS := Axis.LimitsEnabled, LIMITPOS := Axis.LimitPositive, LIMITNEG := Axis.LimitNegative, LIMITDEC := Axis.LimitDeceleration);
Valid := Enable;
Busy := Enable;
IF Enable THEN Velocity := Axis.Kernel.VEL; END_IF
Axis.State := AXIS_LibState(Axis.Kernel.STATE);
Axis.SetPosition := Axis.Kernel.X;
Axis.SetVelocity := Axis.Kernel.VEL;
Axis.ActualPosition := Axis.Kernel.X;
Axis.ActualVelocity := Axis.Kernel.VEL;
Axis.Error := Axis.Kernel.ERR <> 0;
Axis.ErrorID := Axis.Kernel.ERR;
END_FUNCTION_BLOCK

FUNCTION_BLOCK MC_ReadStatus
VAR_IN_OUT
  Axis : AXIS_REF;
END_VAR
VAR_INPUT
  Enable : BOOL;
END_VAR
VAR_OUTPUT
  Valid : BOOL;
  Busy : BOOL;
  Error : BOOL;
  ErrorID : INT;
  ErrorStop : BOOL;
  Disabled : BOOL;
  Stopping : BOOL;
  Homing : BOOL;
  Standstill : BOOL;
  DiscreteMotion : BOOL;
  ContinuousMotion : BOOL;
  SynchronizedMotion : BOOL;
END_VAR
Axis.Kernel(CMD := 0, LIMITS := Axis.LimitsEnabled, LIMITPOS := Axis.LimitPositive, LIMITNEG := Axis.LimitNegative, LIMITDEC := Axis.LimitDeceleration);
Valid := Enable;
Busy := Enable;
IF Enable THEN
  ErrorStop := Axis.Kernel.STATE = 7;
  Disabled := Axis.Kernel.STATE = 0;
  Stopping := Axis.Kernel.STATE = 6;
  Standstill := Axis.Kernel.STATE = 1;
  DiscreteMotion := Axis.Kernel.STATE = 3;
  ContinuousMotion := Axis.Kernel.STATE = 4;
  SynchronizedMotion := Axis.Kernel.STATE = 5;
  Homing := Axis.Kernel.STATE = 2;
END_IF
Axis.State := AXIS_LibState(Axis.Kernel.STATE);
Axis.SetPosition := Axis.Kernel.X;
Axis.SetVelocity := Axis.Kernel.VEL;
Axis.ActualPosition := Axis.Kernel.X;
Axis.ActualVelocity := Axis.Kernel.VEL;
Axis.Error := Axis.Kernel.ERR <> 0;
Axis.ErrorID := Axis.Kernel.ERR;
END_FUNCTION_BLOCK
