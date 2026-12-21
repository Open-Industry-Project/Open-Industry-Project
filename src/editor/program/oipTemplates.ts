/** The SDK uses a literal width. The behavior editor links the four width fields. */
export function laneCounter(width: string): string {
  return `record Lane { blocked: bool, arrival: bool }
input eyes: [bool; ${width}] = "Eye";
output counts: [dint; ${width}] = "Count";
state lanes: [Lane; ${width}] = [Lane(false, false); ${width}];

for i in 0..len(lanes) {
  next lanes[i].blocked = eyes[i];
  next lanes[i].arrival = eyes[i] && !lanes[i].blocked;
  write counts[i] = previous(counts)[i] + (lanes[i].arrival ? 1 : 0);
}`
}
