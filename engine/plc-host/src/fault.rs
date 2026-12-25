//! The first eight arena bytes describe a compiler-generated fault. A host
//! trap without this marker keeps its original error.
pub struct ScanFault {
    pub body: u32,
    pub offset: u32,
    pub(crate) kind: u32,
    pub(crate) detail: u32,
    pub(crate) wide: u64,
}

impl ScanFault {
    // An import or fuel trap has no fault marker. Discard any copy count
    // before handing the partial arena back to the controller.
    pub(crate) fn from_trap(arena: &mut [u8]) -> Option<Self> {
        let header = arena.first_chunk_mut::<8>()?;
        if header[..4] == [0; 4] {
            header[4..].fill(0);
            return None;
        }
        Self::read(arena)
    }

    pub fn read(arena: &[u8]) -> Option<Self> {
        let header = arena.first_chunk::<8>()?;
        let tag = u32::from_le_bytes(header[..4].try_into().unwrap());
        let kind = (tag >> 16).checked_sub(0x5750)?;
        if !matches!(kind, 0..=23 | 30..=45) {
            return None;
        }
        let detail = u32::from_le_bytes(header[4..].try_into().unwrap());
        let mut wide = 0;
        let offset = if matches!(kind, 36 | 37 | 40 | 41) {
            let data = arena.get(detail as usize..)?.first_chunk::<12>()?;
            wide = u64::from_le_bytes(data[..8].try_into().unwrap());
            u32::from_le_bytes(data[8..].try_into().unwrap())
        } else if kind == 38 {
            detail & 0xffffff
        } else if matches!(kind, 13 | 14 | 39) {
            detail & 65535
        } else {
            detail
        };
        Some(Self {
            body: tag & 65535,
            offset,
            kind,
            detail,
            wide,
        })
    }

    pub(crate) fn describe(self, cause: impl FnOnce() -> String) -> String {
        let Self {
            body,
            offset,
            kind,
            detail,
            wide,
        } = self;
        let value = (detail as i32) >> 16;
        let message = match kind {
            0..=3 => "loop iteration limit exceeded".to_owned(),
            4 | 6 => "division by zero".to_owned(),
            5 => "MOD by zero".to_owned(),
            7 => "TIME_OF_DAY before midnight".to_owned(),
            8 => "TIME_OF_DAY past midnight".to_owned(),
            9 => "DATE_AND_TIME before 1970-01-01".to_owned(),
            10 => "DATE_AND_TIME past 2106-02-07-06:28:15".to_owned(),
            11 => "a REF_TO that is NULL was dereferenced".to_owned(),
            12 => "call through an interface that refers to no instance".to_owned(),
            13 => format!("array index {value} out of bounds"),
            40 | 41 => {
                let number = if kind == 40 {
                    wide as i64 as f64
                } else {
                    wide as f64
                };
                format!(
                    "array index {} out of bounds",
                    ryu_js::Buffer::new().format_finite(number)
                )
            }
            42 => cause(),
            43 => "ARRAY[*] has no bound argument".to_owned(),
            44 => "configuration value is outside the declared subrange".to_owned(),
            45 => "whole-array copies exceeded 64 MiB in one program invocation".to_owned(),
            14 => format!("{value} is outside the declared subrange"),
            36 => format!("{} is outside the declared subrange", wide as i64),
            37 => format!("{wide} is outside the declared subrange"),
            15 => "ASSERT failed. The condition evaluated to FALSE.".to_owned(),
            16 => "method calls nested deeper than 64: a method that calls itself without end?"
                .to_owned(),
            17 => "invalid character code".to_owned(),
            18 => "DATE_AND_TIME before 1970-01-01, which a target's DT cannot hold".to_owned(),
            19 => {
                "DATE_AND_TIME past 2106-02-07-06:28:15, which a target's DT cannot hold".to_owned()
            }
            20 => "Only the owning task can unlock a mutex.".to_owned(),
            21 => "Another task owns this mutex. Use TRYLOCK to test for contention.".to_owned(),
            22 => "Mutex lock count overflow.".to_owned(),
            23 => "This semaphore is busy. Use TRY_ACQUIRE to test for contention.".to_owned(),
            30 => "LTOD before midnight".to_owned(),
            31 => "LTOD past midnight".to_owned(),
            32 => "LDT before 1970-01-01".to_owned(),
            33 => "LDT past 2262-04-11-23:47:16.854775807".to_owned(),
            34 => "duration does not fit in LTIME".to_owned(),
            35 => "LTIME needs a finite scale factor".to_owned(),
            38 => match detail >> 24 {
                1 => "WSTRING needs an even number of bytes for UTF-16LE",
                2 => "STRING cannot encode a NUL character in a zero-padded byte array",
                3 => "WSTRING cannot encode a NUL character in a zero-padded byte array",
                4 => "USTRING cannot encode a NUL character in a zero-padded byte array",
                5 => "STRING contains a character outside Latin-1",
                6 => "WSTRING contains an unpaired surrogate",
                7 => "USTRING contains an unpaired surrogate",
                8 => "invalid UTF-8 in byte array",
                9 => "invalid UTF-16LE in byte array",
                10 => "byte array has data following a NUL character",
                _ => "invalid byte encoding",
            }
            .to_owned(),
            39 => format!(
                "text needs {} bytes, but the array holds fewer",
                detail >> 16
            ),
            _ => unreachable!(),
        };
        format!("{message} (body {body}, offset {offset})")
    }
}

#[cfg(all(test, not(target_arch = "wasm32")))]
mod tests {
    use super::ScanFault;
    use crate::Program;
    use oip_plc_compiler::Compiler;
    use wasmtime::Result;

    #[test]
    fn copy_watchdog_covers_repeated_block_calls_and_resets_on_return() -> Result<()> {
        let source = "VAR_GLOBAL Src, Dst : ARRAY[0..65535] OF BOOL; END_VAR
            FUNCTION_BLOCK Transfer
                VAR_EXTERNAL Src, Dst : ARRAY[0..65535] OF BOOL; END_VAR
                Dst := Src;
            END_FUNCTION_BLOCK
            FUNCTION_BLOCK Driver
                VAR op : Transfer; END_VAR
                op();
            END_FUNCTION_BLOCK
            PROGRAM Main
                VAR_EXTERNAL Src : ARRAY[0..65535] OF BOOL; END_VAR
                VAR n, i, completed : DINT; done : BOOL; run : Driver; END_VAR
                completed := 0; done := FALSE;
                FOR i := 1 TO n DO
                    Src[65535] := (i MOD 2) = 0;
                    run();
                    completed := i;
                END_FOR;
                IF n = 1024 THEN RETURN; END_IF;
                done := TRUE;
            END_PROGRAM";
        let text = source.encode_utf16().collect::<Vec<_>>();
        let image = Compiler::default()
            .compile(&text)
            .unwrap_or_else(|| panic!("{:?}", oip_plc_compiler::diagnose(&text)));
        let mut program = Program::load(&image)?;
        let offset = |n: usize| (image.base + image.main.fields[n].offset) as usize;
        let request = offset(0)..offset(0) + 4;
        let completed = offset(2)..offset(2) + 4;
        program.arena_mut()[request.clone()].copy_from_slice(&1024i32.to_le_bytes());
        for _ in 0..2 {
            program.scan(1.)?;
            assert_eq!(&program.arena()[completed.clone()], &1024i32.to_le_bytes());
            assert_eq!(program.arena()[offset(3)], 0);
            assert_eq!(&program.arena()[..8], &[0; 8]);
        }
        program.arena_mut()[request.clone()].copy_from_slice(&1025i32.to_le_bytes());
        let error = program.scan(1.).unwrap_err().to_string();
        assert!(
            error.contains("whole-array copies exceeded 64 MiB"),
            "{error}"
        );
        let fault = ScanFault::read(program.arena()).unwrap();
        assert_eq!(
            image.fault_site(fault.body, fault.offset),
            Some((source.find("Dst := Src;").unwrap() as u32, None))
        );
        assert_eq!(&program.arena()[completed], &1024i32.to_le_bytes());
        let last = |n: usize| 8 + image.globals.fields[n].offset as usize + 65535;
        assert_eq!(program.arena()[last(0)], 0);
        assert_eq!(program.arena()[last(1)], 1);
        program.arena_mut()[request].copy_from_slice(&1i32.to_le_bytes());
        program.scan(1.)?;
        assert_eq!(&program.arena()[..8], &[0; 8]);
        assert_eq!(program.arena()[offset(3)], 1);
        assert_eq!(program.arena()[last(1)], 0);
        Ok(())
    }

    // The compiler moves types ahead of their uses and globals ahead of the programs. A fault
    // still names the statement as the author wrote it.
    #[test]
    fn a_fault_names_its_statement_when_the_compiler_reorders_the_document() -> Result<()> {
        let types =
            "TYPE\n Outer: STRUCT i: Inner; END_STRUCT;\n Inner: STRUCT v: DINT; END_STRUCT;\n
            L: ARRAY[0..2] OF Outer;\nEND_TYPE\n";
        let body =
            "PROGRAM Main VAR n:L; k:DINT:=7; END_VAR\nn[0].i.v:=3;\nn[k].i.v:=4;\nEND_PROGRAM\n";
        let cases = [
            format!("{types}{body}"),
            format!("{body}{types}"),
            format!(
                "{}{body}",
                types.replace("END_STRUCT;\nEND_TYPE", "END_STRUCT\nEND_TYPE")
            ),
            format!(
                "{types}FUNCTION_BLOCK F VAR n:L; k:DINT:=7; END_VAR\n\nn[0].i.v:=3;\nn[k].i.v:=4;\nEND_FUNCTION_BLOCK\nPROGRAM Main VAR f1:F; END_VAR f1(); END_PROGRAM"
            ),
            format!("{types}{}", body.replace("k:DINT", "m:(Idle,Run); k:DINT")),
            format!(
                "{types}TYPE Mode:(Idle,Run); END_TYPE {}",
                body.replace("k:DINT", "m:Mode; k:DINT")
                    .replace("n[0]", "m:=Mode.Run; n[0]")
            ),
            format!(
                "{types}{}CONFIGURATION C VAR_GLOBAL n:L; END_VAR RESOURCE R ON PLC TASK t(INTERVAL:=T#10ms,PRIORITY:=1); PROGRAM P1 WITH t:Main; END_RESOURCE END_CONFIGURATION",
                body.replace("VAR n:L;", "VAR_EXTERNAL n:L; END_VAR VAR")
            ),
        ];
        for source in cases {
            let text = source.encode_utf16().collect::<Vec<_>>();
            let image = Compiler::default()
                .compile(&text)
                .unwrap_or_else(|| panic!("{:?}\n{source}", oip_plc_compiler::diagnose(&text)));
            let mut program = Program::load(&image)?;
            let result = if image.schedule.is_some() {
                program.scan_task(1., 0)
            } else {
                program.scan(1.)
            };
            assert!(result.is_err(), "{source}");
            let fault = ScanFault::read(program.arena()).unwrap();
            let (at, _) = image.fault_site(fault.body, fault.offset).unwrap();
            // The browser and the desktop app each have a reader of the position.
            let detail = image.fault_detail(fault.body, fault.offset, fault.kind);
            assert_eq!(detail.map(|d| d.offset), Some(at), "{source}");
            let line = source[..at as usize].matches('\n').count();
            assert_eq!(source.lines().nth(line), Some("n[k].i.v:=4;"), "{source}");
        }
        Ok(())
    }

    // Each program has an earlier division, so a site matched to the wrong one names the wrong line.
    #[test]
    fn a_fault_names_its_statement_through_every_pass_that_rewrites_the_text() -> Result<()> {
        let programs = [
            "NAMESPACE Lib\nFUNCTION_BLOCK Half\nVAR_INPUT i : INT; END_VAR\nVAR q : INT; END_VAR\nq := 8 / 2;\nq := 8 / i; // here\nEND_FUNCTION_BLOCK\nEND_NAMESPACE\nPROGRAM Main VAR f1 : Lib.Half; END_VAR\nf1(i := 0);\nEND_PROGRAM",
            "FUNCTION Half : INT\nVAR_INPUT i : INT; END_VAR\nHalf := 8 / 2;\nHalf := 8 / i; // here\nEND_FUNCTION\nPROGRAM Main\nVAR n : INT; p : REF_TO INT; END_VAR\np := REF(n);\nn := 6 / 3;\np^ := Half(0);\nEND_PROGRAM",
            "FUNCTION Half : INT\nVAR_INPUT i : INT; END_VAR\nHalf := i / 2;\nEND_FUNCTION\nPROGRAM Main\nVAR n, z : INT; p : REF_TO INT; END_VAR\np := REF(n);\nn := Half(4);\nn := 6 / z; // here\nn := 6 / 3;\nEND_PROGRAM",
            "CLASS C\nVAR s : INT; END_VAR\nMETHOD PUBLIC M : INT\nVAR_INPUT i : INT; END_VAR\ns := 4 / 2;\nM := s / i; // here\nEND_METHOD\nEND_CLASS\nPROGRAM Main\nVAR c1 : C; n : INT; END_VAR\nn := 8 / 2;\nn := c1.M(i := 0);\nEND_PROGRAM",
            "TYPE Box : STRUCT id : INT; END_STRUCT; END_TYPE\nPROGRAM Main\nVAR a : ARRAY[1..3] OF Box; p : REF_TO Box; i : INT := 3; END_VAR\ni := i + 1;\np := REF(a[i]); // here\np^.id := 1;\nEND_PROGRAM",
            "PROGRAM Main\nVAR CONSTANT LongName : INT := 4; END_VAR\nVAR a : BOOL := TRUE; z, n : INT; c : BOOL; END_VAR\nLADDER\n|a| (c);\nEND_LADDER\nn := LongName / 2;\nn := LongName / z; // here\nEND_PROGRAM",
            "TYPE Level : INT(1..5); Tank : STRUCT fill : Level; END_STRUCT; END_TYPE\nPROGRAM Main\nVAR t : Tank; k : INT := 9; END_VAR\nt.fill := 2;\nt.fill := k; // here\nEND_PROGRAM",
        ];
        for source in programs {
            let text = source.encode_utf16().collect::<Vec<_>>();
            let image = Compiler::default()
                .compile(&text)
                .unwrap_or_else(|| panic!("{:?}\n{source}", oip_plc_compiler::diagnose(&text)));
            let mut program = Program::load(&image)?;
            assert!(program.scan(1.).is_err(), "{source}");
            let fault = ScanFault::read(program.arena()).unwrap();
            let (at, _) = image.fault_site(fault.body, fault.offset).unwrap();
            // The browser and the desktop app each have a reader of the position.
            let detail = image.fault_detail(fault.body, fault.offset, fault.kind);
            assert_eq!(detail.map(|d| d.offset), Some(at), "{source}");
            let line = source[..at as usize].matches('\n').count();
            assert!(
                source.lines().nth(line).unwrap().ends_with("// here"),
                "line {}\n{source}",
                line + 1
            );
        }
        Ok(())
    }

    #[test]
    fn unmarked_traps_clear_the_temporary_copy_count() {
        let mut arena = [0, 0, 0, 0, 11, 22, 33, 44, 55];
        assert!(ScanFault::from_trap(&mut arena).is_none());
        assert_eq!(arena, [0, 0, 0, 0, 0, 0, 0, 0, 55]);
    }
}
