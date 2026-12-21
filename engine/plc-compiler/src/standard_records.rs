//! Standard instance fields in the typed arena. An empty name marks
//! private storage. Direction 1 is an input and 2 is a readable output.
use crate::{Scalar, layout};
use Scalar::*;

type Pin = (&'static str, Scalar, u8);
// The image lists TYPED_COUNTERS after the ten base blocks in types.ts order.
pub const RTC: usize = 23;
pub const MUTEX: usize = 24;
pub const AXIS: usize = 25;
pub const COUNT: u32 = 26;
pub(crate) const AXIS_INPUTS: [(&str, Scalar); 10] = [
    ("CMD", Int),
    ("P", Lreal),
    ("V", Lreal),
    ("A", Lreal),
    ("D", Lreal),
    ("BUF", Bool),
    ("LIMITS", Bool),
    ("LIMITPOS", Lreal),
    ("LIMITNEG", Lreal),
    ("LIMITDEC", Lreal),
];

pub(crate) fn base(kind: usize) -> usize {
    match kind {
        10..=21 => 4 + (kind - 10) / 4,
        _ => kind,
    }
}

pub(crate) fn width(kind: usize) -> usize {
    if (10..=21).contains(&kind) {
        [1, 3, 2, 4][(kind - 10) % 4]
    } else {
        0
    }
}

const fn counter(ty: Scalar, up: bool) -> [Pin; 5] {
    [
        ("CV", ty, 2),
        ("Q", Bool, 2),
        (if up { "CU" } else { "CD" }, Bool, 1),
        (if up { "R" } else { "LD" }, Bool, 1),
        ("PV", ty, 1),
    ]
}

const fn pair(ty: Scalar) -> [Pin; 8] {
    [
        ("CV", ty, 2),
        ("QU", Bool, 2),
        ("QD", Bool, 2),
        ("CU", Bool, 1),
        ("CD", Bool, 1),
        ("R", Bool, 1),
        ("LD", Bool, 1),
        ("PV", ty, 1),
    ]
}

const UP: [[Pin; 5]; 5] = [
    counter(Int, true),
    counter(Dint, true),
    counter(Udint, true),
    counter(Lint, true),
    counter(Ulint, true),
];
const DOWN: [[Pin; 5]; 5] = [
    counter(Int, false),
    counter(Dint, false),
    counter(Udint, false),
    counter(Lint, false),
    counter(Ulint, false),
];
const PAIR: [[Pin; 8]; 5] = [pair(Int), pair(Dint), pair(Udint), pair(Lint), pair(Ulint)];
const EDGE: &[Pin] = &[("Q", Bool, 2), ("CLK", Bool, 1)];
const TIMER: &[Pin] = &[
    ("Q", Bool, 2),
    ("ET", Time, 2),
    ("", Bool, 0),
    ("", Lreal, 0),
    ("IN", Bool, 1),
    ("PT", Time, 1),
];

pub fn kind(name: &str) -> Option<usize> {
    Some(match name {
        "R_TRIG" => 0,
        "F_TRIG" => 1,
        "SR" => 2,
        "RS" => 3,
        "CTU" => 4,
        "CTD" => 5,
        "CTUD" => 6,
        "TON" => 7,
        "TOF" => 8,
        "TP" => 9,
        "SEMA" => 22,
        "RTC" => RTC,
        "MUTEX" => MUTEX,
        "OIP_FN_AXIS_KERNEL" => AXIS,
        _ => {
            let (kind, ty) = name.split_once('_')?;
            let offset = match kind {
                "CTU" => 10,
                "CTD" => 14,
                "CTUD" => 18,
                _ => return None,
            };
            offset
                + ["DINT", "LINT", "UDINT", "ULINT"]
                    .iter()
                    .position(|&t| t == ty)?
        }
    })
}

pub fn name(kind: usize) -> Option<&'static str> {
    Some(match kind {
        0 => "R_TRIG",
        1 => "F_TRIG",
        2 => "SR",
        3 => "RS",
        4 => "CTU",
        5 => "CTD",
        6 => "CTUD",
        7 => "TON",
        8 => "TOF",
        9 => "TP",
        10 => "CTU_DINT",
        11 => "CTU_LINT",
        12 => "CTU_UDINT",
        13 => "CTU_ULINT",
        14 => "CTD_DINT",
        15 => "CTD_LINT",
        16 => "CTD_UDINT",
        17 => "CTD_ULINT",
        18 => "CTUD_DINT",
        19 => "CTUD_LINT",
        20 => "CTUD_UDINT",
        21 => "CTUD_ULINT",
        22 => "SEMA",
        RTC => "RTC",
        MUTEX => "MUTEX",
        AXIS => "AXIS_KERNEL",
        _ => return None,
    })
}

/// Private state field names for standard blocks (matches blockState diagnostics).
pub fn state_field_name(kind: usize, index: usize) -> &'static str {
    match (base(kind), index) {
        (7 | 8, 2) | (9, 3) => "running",
        (7 | 8, 3) | (9, 4) | (RTC, 5) => "start",
        (RTC, 4) => "preset",
        _ => "",
    }
}

/// Timers, clocks, synchronization primitives and motion kernels reset on warm restart.
pub fn is_retained_block(kind: usize) -> bool {
    !matches!(base(kind), 7 | 8 | 9 | 22 | RTC | MUTEX | AXIS)
}

pub fn byte_size(kind: usize) -> Option<u32> {
    shape(kind)?.first().copied()
}

// These inputs share storage with the previous edge. The scalar call
// carries its supplied pins in this order until the edge has been tested.
pub fn edges(kind: usize) -> &'static [&'static str] {
    match base(kind) {
        0 | 1 => &["CLK"],
        4 => &["CU"],
        5 => &["CD"],
        6 => &["CU", "CD"],
        9 | RTC => &["IN"],
        _ => &[],
    }
}

pub fn pins(kind: usize) -> Option<&'static [Pin]> {
    Some(match base(kind) {
        0 | 1 => EDGE,
        2 => &[("Q1", Bool, 2), ("S1", Bool, 1), ("R", Bool, 1)],
        3 => &[("Q1", Bool, 2), ("S", Bool, 1), ("R1", Bool, 1)],
        22 => &[("BUSY", Bool, 2), ("CLAIM", Bool, 1), ("RELEASE", Bool, 1)],
        MUTEX => &[("OWNER", Udint, 2), ("LOCK_COUNT", Udint, 2)],
        AXIS => &[
            ("CMDID", Dint, 2),
            ("CURCMD", Dint, 2),
            ("DONECMD", Dint, 2),
            ("QLO", Dint, 2),
            ("QHI", Dint, 2),
            ("STATE", Int, 2),
            ("X", Lreal, 2),
            ("VEL", Lreal, 2),
            ("ERR", Int, 2),
            ("POWERED", Bool, 2),
            ("HOMED", Bool, 2),
        ],
        RTC => &[
            ("Q", Bool, 2),
            ("CDT", Dt, 2),
            ("IN", Bool, 1),
            ("PDT", Dt, 1),
            ("", Dt, 0),
            ("", Lreal, 0),
        ],
        4 => &UP[width(kind)],
        5 => &DOWN[width(kind)],
        6 => &PAIR[width(kind)],
        7 | 8 => TIMER,
        9 => &[
            ("Q", Bool, 2),
            ("ET", Time, 2),
            ("IN", Bool, 1),
            ("", Bool, 0),
            ("", Lreal, 0),
            ("PT", Time, 1),
        ],
        _ => return None,
    })
}

// Input fields are stored in declaration order. Aliases never occupy a slot.
pub(crate) fn positional(kind: usize, index: usize) -> Option<&'static str> {
    pins(kind)?
        .iter()
        .filter(|p| p.2 == 1)
        .nth(index)
        .map(|p| p.0)
}

pub(crate) fn input_alias(kind: usize, name: &str) -> Option<&'static str> {
    match (base(kind), name) {
        (2, "SET1") => Some("S1"),
        (2 | 4 | 6, "RESET") => Some("R"),
        (3, "SET") => Some("S"),
        (3, "RESET1") => Some("R1"),
        _ => None,
    }
}

pub(crate) fn shape(kind: usize) -> Option<Vec<u32>> {
    let mut shape = vec![2];
    for &(_, t, _) in pins(kind)? {
        let dimensions = layout::plan(&[1, t as u32, 0]);
        shape.extend(dimensions.get(..2)?);
    }
    Some(layout::plan(&shape))
}

pub fn offsets(kind: usize) -> Option<Vec<u32>> {
    Some(shape(kind)?.split_off(2))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Compiler;

    #[test]
    fn clock_takes_a_timestamp_and_keeps_its_previous_input() {
        assert_eq!(offsets(RTC).unwrap(), [0, 8, 16, 24, 32, 40]);
        let pre = "VAR_INPUT Enabled:BOOL; Preset:DT; END_VAR VAR clk:RTC; Stamp:DT; Valid:BOOL; END_VAR ";
        let mut c = Compiler::default();
        for body in [
            "clk(IN:=Enabled,PDT:=Preset,Q=>Valid,CDT=>Stamp);",
            "clk(TRUE,DT#1970-01-01-00:00:02); clk(PDT:=Preset); Stamp:=clk.CDT;",
            "clk(); clk(IN:=FALSE); clk(IN:=TRUE);",
        ] {
            assert!(
                c.compile(&format!("{pre}{body}").encode_utf16().collect::<Vec<_>>())
                    .is_some(),
                "{body}"
            );
        }
        assert!(
            c.compile(
                &format!("{pre}clk(IN:=TRUE,PDT:=T#1s);")
                    .encode_utf16()
                    .collect::<Vec<_>>()
            )
            .is_none()
        );
    }

    #[test]
    fn semaphores_keep_their_omitted_inputs() {
        assert_eq!(offsets(22).unwrap(), [0, 1, 2]);
        let src = "VAR a,b:SEMA; held,free:BOOL; END_VAR
            a(TRUE,FALSE); a(RELEASE:=TRUE); held:=a.BUSY;
            a(CLAIM:=FALSE); free:=NOT b.BUSY;";
        assert!(
            Compiler::default()
                .compile(&src.encode_utf16().collect::<Vec<_>>())
                .is_some()
        );
    }

    #[test]
    fn counters_preserve_separate_edges_and_align_the_preset() {
        assert_eq!(offsets(4).unwrap(), [0, 2, 3, 4, 6]);
        assert_eq!(offsets(5).unwrap(), [0, 2, 3, 4, 6]);
        assert_eq!(offsets(6).unwrap(), [0, 2, 3, 4, 5, 6, 7, 8]);
        let mut c = Compiler::default();
        let prelude = "VAR a:CTU; b:CTD; pair:CTUD; step:BOOL; n:INT; END_VAR ";
        let mut compile = |body: &str| {
            c.compile(
                &format!("{prelude}{body}")
                    .encode_utf16()
                    .collect::<Vec<_>>(),
            )
        };
        let body = "a(CU:=step, RESET:=FALSE, PV:=3); b(CD:=step, LD:=TRUE, PV:=2);
            IF step THEN pair(CD:=NOT step, CU:=step, CV=>n); END_IF;
            pair(CU:=FALSE); pair(CD:=TRUE); pair();";
        let image = compile(body).unwrap();
        assert_eq!(image.main.size, 30);
        let reversed = body.replace("CD:=NOT step, CU:=step", "CU:=step, CD:=NOT step");
        assert_eq!(image.main.module, compile(&reversed).unwrap().main.module);
        for invalid in [
            "a(CD:=step);",
            "pair(CU:=n);",
            "b(PV:=TRUE);",
            "pair(CD:=step, CD:=FALSE);",
        ] {
            assert!(compile(invalid).is_none(), "{invalid}");
        }
    }
}
