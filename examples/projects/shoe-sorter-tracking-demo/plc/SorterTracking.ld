(* Shoe sorter demo, the sorter in PLC outputs mode: this program tracks every carton itself, as a PLC does on a
   sorter without its own controller. The sorter only moves its shoes: a divert bit per exit, and a preset.

   Layout (world metres, flow +X): the infeed belt runs x 0..4.085 at 2 m/s. At x = 2 the photo eye ScanEye and the
   colour sensor ScanColor look across it, like a barcode scanner. The sorter runs x 4.085..23.085 at 2 m/s with ten
   exits, from the infeed 1 R, 2 L, 3 L, 4 R, 5 R, 6 L, 7 R, 8 L, 9 R, 10 L, 1.7 m apart, each onto a 30 degree spur
   with a despawner at its end. A despawner past the discharge end takes the cartons not diverted.

   Destination: the colour code 1..10 is the exit. White reads 0 and runs to the end. The code read while ScanEye is
   blocked is queued when the carton's back clears the eye.

   Tracking. The sorter's induction eye SorterInduct is 0.3 m after its infeed end, and SorterEnc is its slat travel in
   metres. The program keeps a tracking table, Track, one cell per 0.04 m of deck: each time the encoder has moved
   0.04 m the table moves one cell down the deck (Ptr steps back by one, so Track[(Ptr + j) MOD 512] is j cells past
   the eye) and the cell now at the eye is cleared. While the eye is blocked the cell at the eye holds the carton's
   exit, so a carton is a run of cells holding its exit number, and it moves with the deck, stopped or not.

   Diverts. A shoe sweeps across when it passes its exit's switch point (the start of the diagonal, 0.77 m
   before the exit's middle) while that exit's bit of DivertWord1 is on. Each exit looks at two cells: 0.12 m before
   its switch point and 0.08 m past it. Its bit is on while either holds its number: from just before the carton's
   front reaches the switch point until its back is past it.

   Preset. With exits on both sides each shoe is put on one edge as it comes round the infeed end, before the eye
   sees the carton: PresetLeft (TRUE: the right edge, to push left). It follows the next carton in the queue, then,
   while the eye is blocked, the carton at the eye. Cartons for opposite sides need about 0.3 m between them. *)
PROGRAM SorterTracking
VAR_INPUT
  FeedHold : BOOL;  (* feedHold.tag: the FEED HOLD button, maintained; holds only the spawner, so the line can empty *)
  ScanEye : BOOL;  (* scanEye.tag: a carton at the scanner *)
  ScanColor : INT;  (* scanColor.colorTag: 1..10, 0 = none or not a listed colour *)
  SorterInduct : BOOL;  (* sorter.inductTag: its induction eye *)
  SorterEnc : REAL;  (* sorter.encoderTag: slat travel, m *)
  SpawnedCount : DINT;  (* spawner.countTag *)
  Exit1Count : INT;  (* sink1.countTag ... *)
  Exit2Count : INT;
  Exit3Count : INT;
  Exit4Count : INT;
  Exit5Count : INT;
  Exit6Count : INT;
  Exit7Count : INT;
  Exit8Count : INT;
  Exit9Count : INT;
  Exit10Count : INT;
  NoSortCount : INT;  (* sinkEnd.countTag: past the discharge end *)
END_VAR
VAR_OUTPUT
  Belt1Run : BOOL;  (* infeed.runTag *)
  SpawnerRun : BOOL;  (* spawner.runTag *)
  SorterRun : BOOL;  (* sorter.runTag *)
  PresetLeft : BOOL;  (* sorter.presetLeftTag *)
  DivertWord1 : DINT;  (* sorter.divertWord1Tag: bit 0 fires exit 1 ... bit 9 exit 10 *)
END_VAR
VAR CONSTANT
  QSIZE : INT := 8;
  TLEN : INT := 512;  (* tracking cells, 20.48 m of deck past the eye *)
  PITCH : REAL := 0.04;  (* m of deck per cell *)
  ExitLeft : ARRAY[0..10] OF BOOL := [FALSE, FALSE, TRUE, TRUE, FALSE, FALSE, TRUE, FALSE, TRUE, FALSE, TRUE];  (* exit n is on the left *)
END_VAR
VAR
  Start : BOOL;  (* a test or the Watch panel may press it; the line also starts on its own, see Running *)
  Stop : BOOL;
  Running : BOOL := TRUE;  (* the demo runs as soon as Play starts; Stop halts it *)
  Assigned1 : INT;  (* cartons scanned for each exit so far *)
  Assigned2 : INT;
  Assigned3 : INT;
  Assigned4 : INT;
  Assigned5 : INT;
  Assigned6 : INT;
  Assigned7 : INT;
  Assigned8 : INT;
  Assigned9 : INT;
  Assigned10 : INT;
  AssignedNoSort : INT;  (* cartons scanned with no destination *)
  QueueLen : INT;  (* cartons scanned and not yet at the induction eye *)
  QueueOverflow : BOOL;  (* a carton was scanned while the queue was full *)
  Delivered : DINT;  (* cartons every despawner took, the eleven together *)
  Scanned : BOOL;  (* this scan, a carton's back cleared the scanner *)
  Inducted : BOOL;  (* this scan, a carton's front reached the induction eye *)
  Seen : INT := 0;  (* colour code read while the current carton is at the scanner *)
  Queue : ARRAY[0..7] OF INT;
  Head : INT := 0;
  Tail : INT := 0;
  DeliveredInt : INT;
  NextDest : INT;  (* the exit of the next carton in the queue, 0 with none *)
  CurDest : INT;  (* the exit of the carton at the induction eye *)
  PresetDest : INT;  (* the carton the shoes coming round are preset for *)
  Track : ARRAY[0..511] OF INT;  (* the tracking table: an exit number per cell, 0 = empty or no sort *)
  Ptr : INT := 0;  (* the cell at the induction eye *)
  LastShift : REAL := 0.0;  (* encoder reading the table last moved at *)
  Moved : REAL;  (* travel since then *)
  I1 : INT;  (* cell before an exit's switch point *)
  I2 : INT;  (* cell past it *)
END_VAR
LADDER
  (* The line runs from the start of Play; Stop drops it, Start brings it back. *)
  [|Start|, |Running|] |/Stop| (Running);
  |Running| (Belt1Run) (SorterRun);
  (* FEED HOLD stops only new cartons, so the line can empty. *)
  |Running| |/FeedHold| (SpawnerRun);
  (* Scanner: keep the colour read while the carton is in front of it. *)
  GT(IN1 := ScanColor, IN2 := 0, OUT) |ScanEye| MOVE(IN := ScanColor, OUT => Seen);
  (* The carton's back cleared the scanner. *)
  |N ScanEye| (Scanned);
  (* Queue its code at the tail. *)
  LT(IN1 := QueueLen, IN2 := QSIZE, OUT) |Scanned| MOVE(IN := Seen, OUT => Queue[Tail]) ADD(IN1 := Tail, IN2 := 1, OUT => Tail) MOD(IN1 := Tail, IN2 := QSIZE, OUT => Tail) ADD(IN1 := QueueLen, IN2 := 1, OUT => QueueLen);
  GE(IN1 := QueueLen, IN2 := QSIZE, OUT) |Scanned| (S QueueOverflow);
  EQ(IN1 := Seen, IN2 := 1, OUT) |Scanned| ADD(IN1 := Assigned1, IN2 := 1, OUT => Assigned1);
  EQ(IN1 := Seen, IN2 := 2, OUT) |Scanned| ADD(IN1 := Assigned2, IN2 := 1, OUT => Assigned2);
  EQ(IN1 := Seen, IN2 := 3, OUT) |Scanned| ADD(IN1 := Assigned3, IN2 := 1, OUT => Assigned3);
  EQ(IN1 := Seen, IN2 := 4, OUT) |Scanned| ADD(IN1 := Assigned4, IN2 := 1, OUT => Assigned4);
  EQ(IN1 := Seen, IN2 := 5, OUT) |Scanned| ADD(IN1 := Assigned5, IN2 := 1, OUT => Assigned5);
  EQ(IN1 := Seen, IN2 := 6, OUT) |Scanned| ADD(IN1 := Assigned6, IN2 := 1, OUT => Assigned6);
  EQ(IN1 := Seen, IN2 := 7, OUT) |Scanned| ADD(IN1 := Assigned7, IN2 := 1, OUT => Assigned7);
  EQ(IN1 := Seen, IN2 := 8, OUT) |Scanned| ADD(IN1 := Assigned8, IN2 := 1, OUT => Assigned8);
  EQ(IN1 := Seen, IN2 := 9, OUT) |Scanned| ADD(IN1 := Assigned9, IN2 := 1, OUT => Assigned9);
  EQ(IN1 := Seen, IN2 := 10, OUT) |Scanned| ADD(IN1 := Assigned10, IN2 := 1, OUT => Assigned10);
  EQ(IN1 := Seen, IN2 := 0, OUT) |Scanned| ADD(IN1 := AssignedNoSort, IN2 := 1, OUT => AssignedNoSort);
  |Scanned| MOVE(IN := 0, OUT => Seen);
  (* The next carton's exit, the head of the queue. *)
  GT(IN1 := QueueLen, IN2 := 0, OUT) MOVE(IN := Queue[Head], OUT => NextDest);
  EQ(IN1 := QueueLen, IN2 := 0, OUT) MOVE(IN := 0, OUT => NextDest);
  (* A carton's front at the induction eye: it takes the head of the queue. *)
  |P SorterInduct| (Inducted);
  |Inducted| MOVE(IN := NextDest, OUT => CurDest);
  GT(IN1 := QueueLen, IN2 := 0, OUT) |Inducted| ADD(IN1 := Head, IN2 := 1, OUT => Head) MOD(IN1 := Head, IN2 := QSIZE, OUT => Head) SUB(IN1 := QueueLen, IN2 := 1, OUT => QueueLen);
  (* Preset: the carton at the eye while it is blocked, else the next one. *)
  |SorterInduct| MOVE(IN := CurDest, OUT => PresetDest);
  |/SorterInduct| MOVE(IN := NextDest, OUT => PresetDest);
  |ExitLeft[PresetDest]| (PresetLeft);
  (* Encoder: each 0.04 m of slat travel moves the table one cell down the deck, and clears the cell at the eye. Twice, so a scan that sees two cells of travel keeps up. *)
  SUB(IN1 := SorterEnc, IN2 := LastShift, OUT => Moved);
  GE(IN1 := Moved, IN2 := PITCH, OUT) ADD(IN1 := LastShift, IN2 := PITCH, OUT => LastShift) ADD(IN1 := Ptr, IN2 := TLEN - 1, OUT => Ptr) MOD(IN1 := Ptr, IN2 := TLEN, OUT => Ptr) MOVE(IN := 0, OUT => Track[Ptr]);
  SUB(IN1 := SorterEnc, IN2 := LastShift, OUT => Moved);
  GE(IN1 := Moved, IN2 := PITCH, OUT) ADD(IN1 := LastShift, IN2 := PITCH, OUT => LastShift) ADD(IN1 := Ptr, IN2 := TLEN - 1, OUT => Ptr) MOD(IN1 := Ptr, IN2 := TLEN, OUT => Ptr) MOVE(IN := 0, OUT => Track[Ptr]);
  (* While the eye is blocked, the cell at the eye holds the carton's exit. *)
  |SorterInduct| MOVE(IN := CurDest, OUT => Track[Ptr]);
  (* Exit 1 (right): switch point 1.23 m past the eye, cells 28 and 33. *)
  ADD(IN1 := Ptr, IN2 := 28, OUT => I1) MOD(IN1 := I1, IN2 := TLEN, OUT => I1) ADD(IN1 := Ptr, IN2 := 33, OUT => I2) MOD(IN1 := I2, IN2 := TLEN, OUT => I2);
  [EQ(IN1 := Track[I1], IN2 := 1, OUT), EQ(IN1 := Track[I2], IN2 := 1, OUT)] (DivertWord1.0);
  (* Exit 2 (left): switch point 2.93 m past the eye, cells 70 and 75. *)
  ADD(IN1 := Ptr, IN2 := 70, OUT => I1) MOD(IN1 := I1, IN2 := TLEN, OUT => I1) ADD(IN1 := Ptr, IN2 := 75, OUT => I2) MOD(IN1 := I2, IN2 := TLEN, OUT => I2);
  [EQ(IN1 := Track[I1], IN2 := 2, OUT), EQ(IN1 := Track[I2], IN2 := 2, OUT)] (DivertWord1.1);
  (* Exit 3 (left): switch point 4.63 m past the eye, cells 113 and 118. *)
  ADD(IN1 := Ptr, IN2 := 113, OUT => I1) MOD(IN1 := I1, IN2 := TLEN, OUT => I1) ADD(IN1 := Ptr, IN2 := 118, OUT => I2) MOD(IN1 := I2, IN2 := TLEN, OUT => I2);
  [EQ(IN1 := Track[I1], IN2 := 3, OUT), EQ(IN1 := Track[I2], IN2 := 3, OUT)] (DivertWord1.2);
  (* Exit 4 (right): switch point 6.33 m past the eye, cells 155 and 160. *)
  ADD(IN1 := Ptr, IN2 := 155, OUT => I1) MOD(IN1 := I1, IN2 := TLEN, OUT => I1) ADD(IN1 := Ptr, IN2 := 160, OUT => I2) MOD(IN1 := I2, IN2 := TLEN, OUT => I2);
  [EQ(IN1 := Track[I1], IN2 := 4, OUT), EQ(IN1 := Track[I2], IN2 := 4, OUT)] (DivertWord1.3);
  (* Exit 5 (right): switch point 8.03 m past the eye, cells 198 and 203. *)
  ADD(IN1 := Ptr, IN2 := 198, OUT => I1) MOD(IN1 := I1, IN2 := TLEN, OUT => I1) ADD(IN1 := Ptr, IN2 := 203, OUT => I2) MOD(IN1 := I2, IN2 := TLEN, OUT => I2);
  [EQ(IN1 := Track[I1], IN2 := 5, OUT), EQ(IN1 := Track[I2], IN2 := 5, OUT)] (DivertWord1.4);
  (* Exit 6 (left): switch point 9.73 m past the eye, cells 240 and 245. *)
  ADD(IN1 := Ptr, IN2 := 240, OUT => I1) MOD(IN1 := I1, IN2 := TLEN, OUT => I1) ADD(IN1 := Ptr, IN2 := 245, OUT => I2) MOD(IN1 := I2, IN2 := TLEN, OUT => I2);
  [EQ(IN1 := Track[I1], IN2 := 6, OUT), EQ(IN1 := Track[I2], IN2 := 6, OUT)] (DivertWord1.5);
  (* Exit 7 (right): switch point 11.43 m past the eye, cells 283 and 288. *)
  ADD(IN1 := Ptr, IN2 := 283, OUT => I1) MOD(IN1 := I1, IN2 := TLEN, OUT => I1) ADD(IN1 := Ptr, IN2 := 288, OUT => I2) MOD(IN1 := I2, IN2 := TLEN, OUT => I2);
  [EQ(IN1 := Track[I1], IN2 := 7, OUT), EQ(IN1 := Track[I2], IN2 := 7, OUT)] (DivertWord1.6);
  (* Exit 8 (left): switch point 13.13 m past the eye, cells 325 and 330. *)
  ADD(IN1 := Ptr, IN2 := 325, OUT => I1) MOD(IN1 := I1, IN2 := TLEN, OUT => I1) ADD(IN1 := Ptr, IN2 := 330, OUT => I2) MOD(IN1 := I2, IN2 := TLEN, OUT => I2);
  [EQ(IN1 := Track[I1], IN2 := 8, OUT), EQ(IN1 := Track[I2], IN2 := 8, OUT)] (DivertWord1.7);
  (* Exit 9 (right): switch point 14.83 m past the eye, cells 368 and 373. *)
  ADD(IN1 := Ptr, IN2 := 368, OUT => I1) MOD(IN1 := I1, IN2 := TLEN, OUT => I1) ADD(IN1 := Ptr, IN2 := 373, OUT => I2) MOD(IN1 := I2, IN2 := TLEN, OUT => I2);
  [EQ(IN1 := Track[I1], IN2 := 9, OUT), EQ(IN1 := Track[I2], IN2 := 9, OUT)] (DivertWord1.8);
  (* Exit 10 (left): switch point 16.53 m past the eye, cells 410 and 415. *)
  ADD(IN1 := Ptr, IN2 := 410, OUT => I1) MOD(IN1 := I1, IN2 := TLEN, OUT => I1) ADD(IN1 := Ptr, IN2 := 415, OUT => I2) MOD(IN1 := I2, IN2 := TLEN, OUT => I2);
  [EQ(IN1 := Track[I1], IN2 := 10, OUT), EQ(IN1 := Track[I2], IN2 := 10, OUT)] (DivertWord1.9);
  (* Cartons every despawner took. *)
  ADD(IN1 := Exit1Count, IN2 := Exit2Count, IN3 := Exit3Count, IN4 := Exit4Count, IN5 := Exit5Count, IN6 := Exit6Count, IN7 := Exit7Count, IN8 := Exit8Count, IN9 := Exit9Count, IN10 := Exit10Count, IN11 := NoSortCount, OUT => DeliveredInt) INT_TO_DINT(IN := DeliveredInt, OUT => Delivered);
END_LADDER
END_PROGRAM
