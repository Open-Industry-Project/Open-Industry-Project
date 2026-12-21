// Two scans prepare the old logic. The timed scan checks its latched
// response and drives the edited logic with Lane at zero.
export function editController(n: number) {
  return `VAR_INPUT Divert : ARRAY[0..${n - 1}] OF BOOL; END_VAR
  VAR_OUTPUT Eye : ARRAY[0..${n - 1}] OF BOOL; Block : ARRAY[0..${n - 1}] OF BOOL; Reset : BOOL; Lane : DINT; END_VAR
  VAR tick, prior : DINT; Full : ARRAY[0..${n - 1}] OF BOOL := [${n}(TRUE)]; END_VAR
  Eye := Full;
  Reset := tick MOD 3 = 0;
  IF tick MOD 3 = 2 THEN Reset := NOT Divert[${n - 1}]; END_IF;
  IF tick MOD 3 = 1 THEN Lane := ${n - 1} - prior; prior := prior + 1; ELSE Lane := 0; END_IF;
  tick := tick + 1;`
}

export function oip(n: number, offset: number) {
  return `oip Sorter {
    input eyes: [bool; ${n}] = "Eye";
    input block: [bool; ${n}] = "Block";
    input reset: bool = "Reset";
    input lane: dint = "Lane";
    output divert: [bool; ${n}] = "Divert";
    state latched: [bool; ${n}] = [false; ${n}];
    for i in 0..len(latched) {
      next latched[i] = !reset && !block[i] && eyes[i] && (latched[i] || lane + ${offset} == i);
      write divert[i] = latched[i];
    }
  }`
}
