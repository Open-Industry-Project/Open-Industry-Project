# Native sorter edit benchmark

Run `node scripts/verify-engine/native-sorter/run.mjs` from the repository root
with Node 24 and Cargo installed. Node loads the [shared fixture](../sorterFixture.ts)
and builds the release binary. The binary times both cases in one process,
alternating the order of each pair. The report shows mean, median and nearest-rank
p95 in milliseconds for 24 source edits per case after four warmups.

Both cases begin with a bound device and an indexed bus. Each edit changes
one offset in the source. Before starting the timer, the old device resets
and latches zone 9,999, then the lane input returns to zero. A valid edit
leaves exactly two zones high, the last zone and the new offset.

| Interval | Work timed |
| --- | --- |
| `compile` | Parse, check and emit the declaration with `oip_script::compile_value`. |
| `bind` | Resolve the placement with `oip_components::bind` and map all 30,002 tags to slots, or compare the compact declarations for reuse. |
| `migrate` | Read the live state. The full bind case interns typed field names and uses `oip_signals::reload::plan`. Reuse keeps the ordered persistent registers. |
| `install` | Assemble a fresh VM image from the edited registers and instructions, restore persistent values and call `Plan::bind_logic`. |
| `step` | Stage the 20,002 input values, execute one 100 Hz logic step and publish the 10,000 outputs to slots. |
| `verify` | Compare every output with the expected value. |
| `total` | Wall time from the new source through verification. |

Reuse is an experiment limited to the sorter's one logic device, fixed tag
parameters, no value parameter substitutions and no machine modes. It
requires identical parameter declarations, ordered ports and typed fields.
An incompatible edit fails the benchmark. Neither case launches an editor,
loads a project, performs full package validation, advances physics or runs
a PLC. Compare these cases to isolate binding costs. Use the general engine
benchmark to measure a complete simulation step.
