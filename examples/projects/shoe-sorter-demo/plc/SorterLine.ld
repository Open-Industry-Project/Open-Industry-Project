(* Shoe sorter demo in ladder: a 19 m shoe sorter in controller mode sorts cartons by colour to ten exits on both
   sides.

   Layout (world metres, flow +X): the infeed belt runs x 0..4.085 at 2 m/s. At x = 2 the photo eye ScanEye and the
   colour sensor ScanColor look across it, like a barcode scanner. The sorter runs x 4.085..23.085 at 2 m/s with ten
   exits, from the infeed 1 R, 2 L, 3 L, 4 R, 5 R, 6 L, 7 R, 8 L, 9 R, 10 L, 1.7 m apart, each onto a 30 degree spur
   with a despawner at its end. A despawner past the discharge end takes the cartons not diverted.

   Destination: the colour code 1..10 is the exit. White reads 0 and runs to the end. The program keeps the code read
   while ScanEye is blocked and queues it when the carton's back clears the eye. SorterDest presents the head of the
   queue. The sorter's induction eye latches it on the carton's front edge, and the head is dropped on the rising
   edge of SorterInduct. The sorter tracks the carton and fires the divert itself, then reports SortPulse with
   SortedExit, or NoSortPulse at the end. Each pulse lasts one sim step, which can span two scans, so it is counted
   on its rising edge. *)
PROGRAM SorterLine
VAR_INPUT
  FeedHold : BOOL;  (* feedHold.tag: the FEED HOLD button, maintained; holds only the spawner, so the line can empty *)
  ScanEye : BOOL;  (* scanEye.tag: a carton at the scanner *)
  ScanColor : INT;  (* scanColor.colorTag: 1..10, 0 = none or not a listed colour *)
  SorterInduct : BOOL;  (* sorter.inductTag: its induction eye *)
  SortedExit : INT;  (* sorter.sortedExitTag *)
  SortPulse : BOOL;  (* sorter.sortPulseTag *)
  NoSortPulse : BOOL;  (* sorter.noSortTag *)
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
  SorterDest : INT;  (* sorter.destTag: the head carton's exit, 0 = no sort *)
END_VAR
VAR CONSTANT
  QSIZE : INT := 8;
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
  Confirm1 : INT;  (* diverts the sorter reported for each exit *)
  Confirm2 : INT;
  Confirm3 : INT;
  Confirm4 : INT;
  Confirm5 : INT;
  Confirm6 : INT;
  Confirm7 : INT;
  Confirm8 : INT;
  Confirm9 : INT;
  Confirm10 : INT;
  NoSortConfirm : INT;  (* cartons the sorter reported run to the end *)
  QueueLen : INT;  (* cartons scanned and not yet inducted *)
  QueueOverflow : BOOL;  (* a carton was scanned while the queue was full *)
  Delivered : DINT;  (* cartons every despawner took, the eleven together *)
  Scanned : BOOL;  (* this scan, a carton's back cleared the scanner *)
  Inducted : BOOL;  (* this scan, the sorter latched the head's destination *)
  Sorted : BOOL;  (* this scan, the sorter reported a divert *)
  Seen : INT := 0;  (* colour code read while the current carton is at the scanner *)
  Queue : ARRAY[0..7] OF INT;
  Head : INT := 0;
  Tail : INT := 0;
  DeliveredInt : INT;
END_VAR
LADDER
  (* Run: the line starts with Play and holds until Stop. *)
  [|Start|, |Running|] |/Stop| (Running);
  |Running| (Belt1Run) (SorterRun);
  |Running| |/FeedHold| (SpawnerRun);
  (* Scanner: keep the colour code while the carton is in front of it. *)
  GT(IN1 := ScanColor, IN2 := 0, OUT) |ScanEye| MOVE(IN := ScanColor, OUT => Seen);
  (* The carton's back cleared the scanner. *)
  |N ScanEye| (Scanned);
  (* Queue its code at the tail. *)
  LT(IN1 := QueueLen, IN2 := QSIZE, OUT) |Scanned| MOVE(IN := Seen, OUT => Queue[Tail]) ADD(IN1 := Tail, IN2 := 1, OUT => Tail) MOD(IN1 := Tail, IN2 := QSIZE, OUT => Tail) ADD(IN1 := QueueLen, IN2 := 1, OUT => QueueLen);
  GE(IN1 := QueueLen, IN2 := QSIZE, OUT) |Scanned| (S QueueOverflow);
  (* Count what was assigned to each exit. *)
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
  (* Induction: the sorter latched the head, so drop it. *)
  |P SorterInduct| (Inducted);
  GT(IN1 := QueueLen, IN2 := 0, OUT) |Inducted| ADD(IN1 := Head, IN2 := 1, OUT => Head) MOD(IN1 := Head, IN2 := QSIZE, OUT => Head) SUB(IN1 := QueueLen, IN2 := 1, OUT => QueueLen);
  (* Present the next carton's exit to the sorter, or 0 with the queue empty. *)
  GT(IN1 := QueueLen, IN2 := 0, OUT) MOVE(IN := Queue[Head], OUT => SorterDest);
  EQ(IN1 := QueueLen, IN2 := 0, OUT) MOVE(IN := 0, OUT => SorterDest);
  (* Confirmations from the sorter. *)
  |P SortPulse| (Sorted);
  EQ(IN1 := SortedExit, IN2 := 1, OUT) |Sorted| ADD(IN1 := Confirm1, IN2 := 1, OUT => Confirm1);
  EQ(IN1 := SortedExit, IN2 := 2, OUT) |Sorted| ADD(IN1 := Confirm2, IN2 := 1, OUT => Confirm2);
  EQ(IN1 := SortedExit, IN2 := 3, OUT) |Sorted| ADD(IN1 := Confirm3, IN2 := 1, OUT => Confirm3);
  EQ(IN1 := SortedExit, IN2 := 4, OUT) |Sorted| ADD(IN1 := Confirm4, IN2 := 1, OUT => Confirm4);
  EQ(IN1 := SortedExit, IN2 := 5, OUT) |Sorted| ADD(IN1 := Confirm5, IN2 := 1, OUT => Confirm5);
  EQ(IN1 := SortedExit, IN2 := 6, OUT) |Sorted| ADD(IN1 := Confirm6, IN2 := 1, OUT => Confirm6);
  EQ(IN1 := SortedExit, IN2 := 7, OUT) |Sorted| ADD(IN1 := Confirm7, IN2 := 1, OUT => Confirm7);
  EQ(IN1 := SortedExit, IN2 := 8, OUT) |Sorted| ADD(IN1 := Confirm8, IN2 := 1, OUT => Confirm8);
  EQ(IN1 := SortedExit, IN2 := 9, OUT) |Sorted| ADD(IN1 := Confirm9, IN2 := 1, OUT => Confirm9);
  EQ(IN1 := SortedExit, IN2 := 10, OUT) |Sorted| ADD(IN1 := Confirm10, IN2 := 1, OUT => Confirm10);
  |P NoSortPulse| ADD(IN1 := NoSortConfirm, IN2 := 1, OUT => NoSortConfirm);
  (* Everything the despawners took. *)
  ADD(IN1 := Exit1Count, IN2 := Exit2Count, IN3 := Exit3Count, IN4 := Exit4Count, IN5 := Exit5Count, IN6 := Exit6Count, IN7 := Exit7Count, IN8 := Exit8Count, IN9 := Exit9Count, IN10 := Exit10Count, IN11 := NoSortCount, OUT => DeliveredInt) INT_TO_DINT(IN := DeliveredInt, OUT => Delivered);
END_LADDER
END_PROGRAM
