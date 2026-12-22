//! An online edit that adds variables moves the cells after them. Match every
//! existing cell by name and list the copies from the live arena to the new
//! one. An added cell keeps its starting value.
use super::scalar_bytes;
use oip_plc_compiler::{Image, Record, Schedule, lexer, standard_records};
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

/// A copy of `len` bytes. Offsets are relative to the record or the arena.
#[derive(Clone, Copy)]
pub(super) struct Span {
    pub from: u32,
    pub to: u32,
    pub len: u32,
}

const INPUT: u8 = 1;
const OUTPUT: u8 = 2;
const IN_OUT: u8 = 8;

enum Generated {
    /// Written before it is read in every scan.
    Scratch,
    /// Edge memory and step state, which the next scan reads.
    State,
}

/// What the compiler's own fields hold. A reference or an interface stores the
/// number of its target, which an added variable can change, so anything not
/// known to be safe returns None and refuses the edit.
fn generated(name: &str) -> Option<Generated> {
    let numbered = |prefix: &str| {
        name.strip_prefix(prefix)
            .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
    };
    if [
        "OIP_PAD_RANGE_",
        "OIP_PAD_DELTA_",
        "OIP_PAD_VALUE_",
        "OIP_FN_Call",
        "OIP_FN_OBJ_R",
        "OIP_FN_OBJ_V",
    ]
    .into_iter()
    .any(numbered)
        || name == "OIP_FN_OBJ_SELECT"
    {
        return Some(Generated::Scratch);
    }
    (name.starts_with("SFC_")
        || name.starts_with("LD_")
        || name.ends_with("#edge")
        || name.ends_with("#was"))
    .then_some(Generated::State)
}

struct Carry<'a> {
    old: &'a Image,
    new: &'a Image,
    blocks: HashMap<(usize, usize), Rc<[Span]>>,
}

impl Carry<'_> {
    /// `ports`: an added input or output here would connect to the machine.
    fn record(&mut self, old: &Record, new: &Record, ports: bool) -> Option<Rc<[Span]>> {
        fn key<'a>(image: &'a Image, f: &'a oip_plc_compiler::Field) -> &'a str {
            // The generated name of a long array holds its position. Use its declaration.
            image.compact_declaration(f).unwrap_or(&f.name)
        }
        if !old.name.eq_ignore_ascii_case(&new.name) {
            return None;
        }
        let mut added = HashMap::with_capacity(new.fields.len());
        for f in &new.fields {
            if added
                .insert(key(self.new, f).to_ascii_uppercase(), f)
                .is_some()
            {
                return None;
            }
        }
        let old_image = self.old;
        let mut spans: Vec<Span> = Vec::new();
        for f in &old.fields {
            if f.indirect {
                // A VAR_IN_OUT reference is written by every call. Others can outlive the scan.
                if f.section == IN_OUT {
                    continue;
                }
                return None;
            }
            if f.hidden
                && f.bulk.is_none()
                && f.location.is_none()
                && matches!(generated(&f.name)?, Generated::Scratch)
            {
                continue;
            }
            let g = added.remove(&key(old_image, f).to_ascii_uppercase())?;
            if (f.section, f.scalar, f.standard, f.capacity, f.bulk)
                != (g.section, g.scalar, g.standard, g.capacity, g.bulk)
                || (f.constant, f.is_enum, f.hidden, f.retain)
                    != (g.constant, g.is_enum, g.hidden, g.retain)
                || f.location != g.location
                || f.block.is_some() != g.block.is_some()
            {
                return None;
            }
            let mut push = |s: Span| match spans.last_mut() {
                Some(last) if last.from + last.len == s.from && last.to + last.len == s.to => {
                    last.len += s.len
                }
                _ => spans.push(s),
            };
            if let (Some(a), Some(b)) = (f.block, g.block) {
                for s in self.block(a, b)?.iter() {
                    push(Span {
                        from: f.offset + s.from,
                        to: g.offset + s.to,
                        len: s.len,
                    });
                }
                continue;
            }
            let len = if let Some((bytes, _)) = f.bulk {
                bytes
            } else if let Some(scalar) = f.scalar {
                scalar_bytes(scalar, f.capacity)
            } else {
                standard_records::byte_size(f.standard?)?
            };
            push(Span {
                from: f.offset,
                to: g.offset,
                len,
            });
        }
        let root = |name: &str| {
            name.split(['[', '.'])
                .next()
                .unwrap_or_default()
                .to_ascii_uppercase()
        };
        let declared: HashSet<_> = old.fields.iter().map(|f| root(key(old_image, f))).collect();
        for f in added.values() {
            let allowed = if f.indirect {
                f.section == IN_OUT
            } else if f.location.is_some() {
                false
            } else if f.hidden && f.bulk.is_none() {
                matches!(generated(&f.name), Some(Generated::Scratch))
            } else {
                // A longer array or a new structure member changes an existing declaration.
                !(ports && matches!(f.section, INPUT | OUTPUT))
                    && !declared.contains(&root(key(self.new, f)))
            };
            if !allowed {
                return None;
            }
        }
        Some(spans.into())
    }

    fn block(&mut self, a: usize, b: usize) -> Option<Rc<[Span]>> {
        if let Some(spans) = self.blocks.get(&(a, b)) {
            return Some(Rc::clone(spans));
        }
        let (old, new) = (self.old, self.new);
        let spans = self.record(old.blocks.get(a)?, new.blocks.get(b)?, false)?;
        self.blocks.insert((a, b), Rc::clone(&spans));
        Some(spans)
    }
}

/// The same tasks, instances and connections. Their arena offsets may differ.
fn same_schedule(old: &Schedule, new: &Schedule) -> bool {
    old.resource == new.resource
        && old.tasks.len() == new.tasks.len()
        && old.instances.len() == new.instances.len()
        && old.tasks.iter().zip(&new.tasks).all(|(a, b)| {
            (&a.name, a.resource, a.interval_ms, a.priority)
                == (&b.name, b.resource, b.interval_ms, b.priority)
                && a.trigger.as_ref().map(|p| &p.path) == b.trigger.as_ref().map(|p| &p.path)
        })
        && old.instances.iter().zip(&new.instances).all(|(a, b)| {
            (&a.name, a.resource, a.program, a.task, a.retain)
                == (&b.name, b.resource, b.program, b.task, b.retain)
                && a.blocks.len() == b.blocks.len()
                && a.blocks
                    .iter()
                    .zip(&b.blocks)
                    .all(|(a, b)| a.name == b.name && a.task == b.task)
                && a.connections.len() == b.connections.len()
                && a.connections.iter().zip(&b.connections).all(|(a, b)| {
                    (&a.name, a.size, a.output, a.alias, a.boolean, a.bytes)
                        == (&b.name, b.size, b.output, b.alias, b.boolean, b.bytes)
                        && a.literal.map(f64::to_bits) == b.literal.map(f64::to_bits)
                        && a.endpoint.as_ref().map(|e| &e.path)
                            == b.endpoint.as_ref().map(|e| &e.path)
                })
        })
}

/// References are lowered to plain numbers. The compiler leaves no type to find them by.
fn has_references(source: &[u16]) -> bool {
    let mut tokens = Vec::new();
    lexer::lex(source, &mut tokens);
    tokens
        .as_chunks::<{ lexer::STRIDE }>()
        .0
        .iter()
        .filter(|t| t[0] == lexer::IDENT)
        .filter_map(|t| source.get(t[1] as usize..t[2] as usize))
        .any(|word| {
            ["REF_TO", "INTERFACE"].into_iter().any(|name| {
                word.len() == name.len()
                    && word
                        .iter()
                        .zip(name.bytes())
                        .all(|(&u, b)| u8::try_from(u).is_ok_and(|u| u.eq_ignore_ascii_case(&b)))
            })
        })
}

/// The copies that carry a running program's state into `new`, or None when
/// `new` does more than add variables, block types and code.
pub(super) fn plan(
    old: &Image,
    old_source: &[u16],
    new: &Image,
    new_source: &[u16],
) -> Option<Vec<Span>> {
    if old.has_mixed_ladder()
        || new.has_mixed_ladder()
        || old.expansion_edges() != new.expansion_edges()
        || old.others.len() != new.others.len()
        || has_references(old_source)
        || has_references(new_source)
    {
        return None;
    }
    // A narrower bound could invalidate a carried value or an active force.
    let ranges: HashSet<_> = new.subrange_keys().collect();
    if !old.subrange_keys().all(|key| ranges.contains(key)) {
        return None;
    }
    let mut carry = Carry {
        old,
        new,
        blocks: HashMap::new(),
    };
    let mut spans = Vec::new();
    let mut place = |rows: &[Span], from: u32, to: u32| {
        spans.extend(rows.iter().map(|s| Span {
            from: from + s.from,
            to: to + s.to,
            len: s.len,
        }));
    };
    // The first eight bytes are the compiler's fault guard.
    place(&carry.record(&old.globals, &new.globals, true)?, 8, 8);
    let programs = std::iter::once((&old.main, &new.main))
        .chain(old.others.iter().zip(&new.others))
        .map(|(a, b)| carry.record(a, b, true))
        .collect::<Option<Vec<_>>>()?;
    match (&old.schedule, &new.schedule) {
        (None, None) => place(&programs[0], old.base, new.base),
        (Some(a), Some(b)) if same_schedule(a, b) => {
            for (a, b) in a.instances.iter().zip(&b.instances) {
                place(programs.get(a.program)?, a.base, b.base);
            }
        }
        _ => return None,
    }
    // A changed starting value needs a restart, as in an edit that moves nothing.
    fn bytes(image: &Image, at: u32, len: u32) -> Option<&[u8]> {
        image.initial.get(at as usize..(at + len) as usize)
    }
    for s in &spans {
        if bytes(old, s.from, s.len)? != bytes(new, s.to, s.len)? {
            return None;
        }
    }
    Some(spans)
}

#[cfg(test)]
mod tests {
    use super::super::Group;
    use crate::Tags;
    use serde_json::{Value, json};

    const CELL: &str = "FUNCTION_BLOCK Cell
        VAR_INPUT Go : BOOL; END_VAR
        VAR_OUTPUT Parts : DINT; END_VAR
        VAR Dwell : TON; END_VAR
        Dwell(IN := Go AND NOT Dwell.Q, PT := T#30ms);
        IF Dwell.Q THEN Parts := Parts + 1; END_IF;
        END_FUNCTION_BLOCK
        FUNCTION Twice : DINT VAR_INPUT N : DINT; END_VAR Twice := 2 * N; END_FUNCTION
        PROGRAM Line
        VAR_INPUT Eye : BOOL; END_VAR
        VAR_OUTPUT Run : BOOL; Total : DINT; END_VAR
        VAR Count : DINT; END_VAR
        VAR Delay : TON; Rise : R_TRIG; Name : STRING[12]; Cells : ARRAY[1..2] OF Cell; I : INT; END_VAR
        Count := Count + 1;
        Rise(CLK := Eye);
        IF Rise.Q THEN Name := 'seen'; END_IF;
        Delay(IN := Eye, PT := T#90ms);
        FOR I := 1 TO 2 DO Cells[I](Go := Eye); END_FOR;
        Run := Delay.Q;
        Total := Twice(N := Cells[1].Parts);
        END_PROGRAM";

    /// The same program with cells added in front of the existing ones, at every level.
    fn grown() -> String {
        CELL.replace(
            "VAR Dwell : TON; END_VAR",
            "VAR Jams : ARRAY[0..4] OF INT := [5(7)]; Dwell : TON; END_VAR",
        )
        .replace(
            "VAR Count : DINT; END_VAR",
            "VAR Hold : BOOL; Settle : TOF; Limit : DINT := 40; Count : DINT; END_VAR",
        )
        .replace(
            "Run := Delay.Q;",
            "Settle(IN := Eye, PT := T#20ms); Run := Delay.Q;",
        )
    }

    struct Rig {
        group: Group,
        out: Tags,
        scan: u64,
    }

    impl Rig {
        fn new(source: &str) -> Self {
            Self::with(json!({"source": source, "hz": 100, "periodSec": 0.01}))
        }
        fn with(config: Value) -> Self {
            Self {
                group: Group::new(&config).unwrap(),
                out: Tags::new(),
                scan: 0,
            }
        }
        fn scans(&mut self, n: usize, eye: bool) {
            for _ in 0..n {
                self.scan += 1;
                let inputs = Tags::from_iter([("Eye".to_owned(), Value::Bool(eye))]);
                self.group.scan(self.scan, &inputs, &mut self.out).unwrap();
            }
        }
        fn read(&self, name: &str) -> Value {
            let probe = self
                .group
                .bind_watch(name)
                .unwrap_or_else(|| panic!("no {name}"));
            self.group.read_watch(&probe)
        }
        fn number(&self, name: &str) -> f64 {
            self.read(name).as_f64().unwrap()
        }
    }

    #[test]
    fn existing_values_move_and_added_ones_start() {
        let (mut edited, mut control) = (Rig::new(CELL), Rig::new(CELL));
        for rig in [&mut edited, &mut control] {
            rig.scans(1, false);
            rig.scans(5, true);
        }
        assert!(edited.group.apply_program(&grown(), false).unwrap());
        assert_eq!(edited.number("Count"), 6.);
        assert_eq!(edited.read("Name"), "seen");
        assert_eq!(edited.number("Limit"), 40.);
        assert_eq!(edited.read("Hold"), false);
        assert_eq!(edited.number("Cells[2].Jams[4]"), 7.);
        for _ in 0..12 {
            for rig in [&mut edited, &mut control] {
                rig.scans(1, true);
            }
            assert_eq!(edited.out, control.out);
            for name in [
                "Count",
                "Delay.ET",
                "Rise.Q",
                "Cells[1].Parts",
                "Cells[2].Parts",
                "Cells[2].Dwell.ET",
            ] {
                assert_eq!(edited.read(name), control.read(name), "{name}");
            }
            // The timer started on scan 2 and reads 90 ms nine scans later. A restarted one
            // would have waited until scan 16.
            assert_eq!(edited.out["Run"], edited.scan >= 11, "scan {}", edited.scan);
        }
        assert_eq!(edited.number("Count"), 18.);
        // The eye never cleared, so the edge must not fire a second time.
        assert_eq!(edited.read("Rise.Q"), false);
        assert!(edited.number("Total") >= 4.);
    }

    #[test]
    fn a_larger_arena_keeps_forces_traces_and_retained_values() {
        let source = "VAR_OUTPUT Out : BOOL; END_VAR
            VAR RETAIN Saved : DINT; END_VAR
            VAR Count : DINT; END_VAR
            Count := Count + 1; Saved := Saved + 2; Out := TRUE;";
        let more = source.replace("VAR Count", "VAR Log : ARRAY[0..29999] OF DINT; Count");
        let mut rig =
            Rig::with(json!({"source": source, "hz": 100, "periodSec": 0.01, "watchSize": 65536}));
        rig.group
            .command(
                &json!({"type": "setForces", "forces": {"Out": false}}),
                &mut rig.out,
            )
            .unwrap();
        assert!(rig.group.start_trace(vec!["Count".into()], 0., false));
        rig.scans(3, false);
        // An editor without a layout for the new arena must not be left with the old one.
        let edit = rig.group.prepare_edit(&more).unwrap();
        assert_eq!(
            rig.group.commit_edit(edit, false, Some(&json!({"watchSize": 65536}))).unwrap(),
            None
        );
        assert_eq!(rig.number("Count"), 3.);
        let edit = rig.group.prepare_edit(&more).unwrap();
        assert_eq!(
            rig.group.commit_edit(edit, false, Some(&json!({"watchSize": 131_072}))).unwrap(),
            Some(true)
        );
        assert_eq!(rig.group.members[0].program.arena().len(), 131_072);
        rig.scans(2, false);
        assert_eq!((rig.number("Count"), rig.number("Saved")), (5., 10.));
        assert_eq!(rig.out["Out"], false);
        let trace = rig.group.finish_trace().unwrap();
        let counts: Vec<_> = trace["changes"]
            .as_array()
            .unwrap()
            .iter()
            .map(|c| c["value"].as_f64().unwrap())
            .collect();
        assert_eq!(counts, [1., 2., 3., 4., 5.]);
        // A warm restart with another variable keeps only what is retained.
        let again = more.replace("Count : DINT", "Spare : LREAL; Count : DINT");
        assert!(rig.group.apply_program(&again, true).unwrap());
        assert_eq!((rig.number("Count"), rig.number("Saved")), (0., 10.));
        assert_eq!(rig.out["Out"], false);
    }

    #[test]
    fn tasks_and_instances_keep_their_own_state() {
        let source = "VAR_GLOBAL Shared : DINT; END_VAR
            PROGRAM P VAR_EXTERNAL Shared : DINT; END_VAR VAR_INPUT Inc : DINT; END_VAR
            VAR Mine : DINT; END_VAR Mine := Mine + Inc; Shared := Shared + 1; END_PROGRAM
            CONFIGURATION C RESOURCE R ON PLC
            TASK Fast(INTERVAL := T#10ms, PRIORITY := 1); TASK Slow(INTERVAL := T#30ms, PRIORITY := 2);
            PROGRAM A WITH Fast : P(Inc := 1); PROGRAM B WITH Slow : P(Inc := 100);
            END_RESOURCE END_CONFIGURATION";
        let more = source
            .replace("VAR_GLOBAL Shared", "VAR_GLOBAL Spare : LREAL; Shared")
            .replace("VAR Mine : DINT", "VAR Peak : LREAL := 2.5; Mine : DINT");
        let (mut edited, mut control) = (Rig::new(source), Rig::new(source));
        for rig in [&mut edited, &mut control] {
            rig.scans(4, false);
        }
        assert!(edited.group.apply_program(&more, false).unwrap());
        for rig in [&mut edited, &mut control] {
            rig.scans(8, false);
        }
        for name in ["A.Mine", "B.Mine", "Shared"] {
            assert_eq!(edited.read(name), control.read(name), "{name}");
        }
        // Twelve releases every 10 ms and four every 30 ms.
        assert_eq!(
            (
                edited.number("A.Mine"),
                edited.number("B.Mine"),
                edited.number("Shared")
            ),
            (12., 400., 16.)
        );
        assert_eq!(edited.number("B.Peak"), 2.5);
    }

    #[test]
    fn references_written_by_each_call_do_not_block_an_edit() {
        let source = "TYPE Box : STRUCT Mass : REAL; Seen : DINT; END_STRUCT; END_TYPE
            FUNCTION_BLOCK Weigh VAR_IN_OUT B : Box; END_VAR VAR Runs : DINT; END_VAR
            Runs := Runs + 1; B.Seen := B.Seen + 1; END_FUNCTION_BLOCK
            PROGRAM Main VAR_OUTPUT Total : DINT; END_VAR VAR Item : Box; Scale : Weigh; END_VAR
            Scale(B := Item); Total := Item.Seen; END_PROGRAM";
        let more = source
            .replace("VAR Runs", "VAR Last : LREAL; Runs")
            .replace("VAR Item", "VAR Spare : Box; Item");
        let mut rig = Rig::new(source);
        rig.scans(3, false);
        assert!(rig.group.apply_program(&more, false).unwrap());
        rig.scans(2, false);
        assert_eq!(rig.out["Total"].as_f64(), Some(5.));
        assert_eq!(
            (rig.number("Scale.Runs"), rig.number("Spare.Seen")),
            (5., 0.)
        );
    }

    #[test]
    fn refuses_what_is_not_an_addition() {
        let grown = grown();
        for (what, change) in [
            (
                "removed",
                grown
                    .replace("I : INT;", "")
                    .replace("FOR I := 1 TO 2 DO Cells[I](Go := Eye); END_FOR;", ""),
            ),
            ("renamed", grown.replace("Count", "Tally")),
            ("retyped", grown.replace("Count : DINT", "Count : UDINT")),
            (
                "new start",
                grown.replace("Count : DINT", "Count : DINT := 5"),
            ),
            ("longer text", grown.replace("STRING[12]", "STRING[20]")),
            ("longer array", grown.replace("ARRAY[1..2]", "ARRAY[1..3]")),
            ("shorter array", grown.replace("ARRAY[1..2]", "ARRAY[1..1]")),
            ("retained", grown.replace("VAR Hold", "VAR RETAIN Hold")),
            (
                "input",
                grown.replace("Eye : BOOL;", "Eye : BOOL; Stop : BOOL;"),
            ),
            (
                "output",
                grown.replace("Run : BOOL;", "Run : BOOL; Jam : BOOL;"),
            ),
            (
                "address",
                grown.replace("Hold : BOOL;", "Hold AT %QX0.1 : BOOL;"),
            ),
            (
                "reference",
                grown.replace("Hold : BOOL;", "Hold : BOOL; Seen : REF_TO DINT;"),
            ),
            ("invalid", grown.replace("Run := Delay.Q", "Run := Missing")),
        ] {
            let mut rig = Rig::new(CELL);
            rig.scans(6, true);
            assert!(!rig.group.apply_program(&change, false).unwrap(), "{what}");
            assert_eq!(rig.number("Count"), 6., "{what}");
            rig.scans(4, true);
            assert_eq!(rig.out["Run"], true, "{what}");
        }
    }

    #[test]
    fn ladder_edges_keep_their_memory_and_owner() {
        let source = "PROGRAM Main
VAR_INPUT Eye, Other : BOOL; END_VAR
VAR_OUTPUT Pulse, Run : BOOL; END_VAR
LADDER
  |P Eye| (Pulse);
  |Eye| (Run);
END_LADDER
END_PROGRAM";
        let more = source
            .replace("LADDER\n  |P", "VAR Hold : BOOL; END_VAR\nLADDER\n  |P")
            .replace("|Eye| (Run)", "|Eye| |/Hold| (Run)");
        let mut rig = Rig::new(source);
        rig.scans(1, true);
        assert_eq!(rig.out["Pulse"], true);
        assert!(
            !rig.group
                .apply_program(&more.replace("P Eye", "P Other"), false)
                .unwrap()
        );
        assert!(rig.group.apply_program(&more, false).unwrap());
        rig.scans(1, true);
        assert_eq!(
            (&rig.out["Pulse"], &rig.out["Run"]),
            (&json!(false), &json!(true))
        );
        rig.scans(1, false);
        rig.scans(1, true);
        assert_eq!(rig.out["Pulse"], true);
    }
}
