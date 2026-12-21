//! Fixed numeric imports for direct controller images. The generated body
//! rounds REAL results at the same point on both hosts.
use oip_plc_text::{compose_time, format_real, format_time, parse_time};
use wasmtime::{Caller, Linker, Memory, Result};

pub(super) fn bind(linker: &mut Linker<()>, memory: Memory) -> Result<()> {
    linker.func_wrap(
        "e",
        "composeTime",
        |year: i32,
         month: i32,
         day: i32,
         hour: i32,
         minute: i32,
         second: i32,
         ms: i32,
         kind: u32| {
            compose_time(kind, [year, month, day, hour, minute, second, ms])
                .map_err(wasmtime::Error::msg)
        },
    )?;
    linker.func_wrap("e", "formatReal", |value: f64| {
        let [a, b, c, d] = format_real(value);
        (a, b, c, d)
    })?;
    linker.func_wrap("e", "formatTime", |value: f64, chunk: u32| {
        let [a, b, c, d] = format_time(value, chunk);
        (a, b, c, d)
    })?;
    linker.func_wrap(
        "e",
        "parseTime",
        move |caller: Caller<'_, ()>, kind: u32, address: u32, capacity: u32| {
            parse_time(memory.data(&caller), kind, address, capacity).unwrap_or(0)
        },
    )?;
    // Use portable libm routines for all transcendental functions so native
    // desktop scans match the browser Wasm build bit for bit.
    linker.func_wrap("e", "LN", libm::log)?;
    linker.func_wrap("e", "LOG", libm::log10)?;
    linker.func_wrap("e", "EXP", libm::exp)?;
    linker.func_wrap("e", "SIN", libm::sin)?;
    linker.func_wrap("e", "COS", libm::cos)?;
    linker.func_wrap("e", "TAN", libm::tan)?;
    linker.func_wrap("e", "ASIN", libm::asin)?;
    linker.func_wrap("e", "ACOS", libm::acos)?;
    linker.func_wrap("e", "ATAN", libm::atan)?;
    linker.func_wrap("e", "EXPT", |x: f64, y: f64| {
        // Match the ECMAScript power operation at the special cases where
        // C99/libm pow returns 1 for an indeterminate exponent.
        if y.is_nan() || (x.abs() == 1. && y.is_infinite()) {
            f64::NAN
        } else {
            libm::pow(x, y)
        }
    })?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Program;
    use oip_plc_compiler::Compiler;

    #[test]
    fn nested_literal_arithmetic_uses_the_callers_width() -> Result<()> {
        let src = "VAR a,b:LREAL; c:REAL; END_VAR
            a:=SQRT(ABS(0.1+0.2)); b:=MIN(0.1+0.2,a); c:=MIN(0.1+0.2,0.9);";
        let image = Compiler::default()
            .compile(&src.encode_utf16().collect::<Vec<_>>())
            .unwrap();
        let mut program = Program::load(&image)?;
        program.scan(1.)?;
        let offset = |n: usize| (image.base + image.main.fields[n].offset) as usize;
        let sum = 0.1_f64 + 0.2;
        assert_eq!(
            &program.arena()[offset(0)..offset(0) + 8],
            &sum.sqrt().to_le_bytes()
        );
        assert_eq!(
            &program.arena()[offset(1)..offset(1) + 8],
            &sum.to_le_bytes()
        );
        assert_eq!(
            &program.arena()[offset(2)..offset(2) + 4],
            &(0.1_f32 + 0.2).to_le_bytes()
        );
        Ok(())
    }

    #[test]
    fn live_calendar_components_keep_precision_and_reject_invalid_dates() -> Result<()> {
        let src = "VAR day:INT; d:DATE; t:LDT; END_VAR
            d:=CONCAT_DATE(1970,1,day); t:=CONCAT_LDT(1970,1,day,0,0,0,1);";
        let image = Compiler::default()
            .compile(&src.encode_utf16().collect::<Vec<_>>())
            .unwrap();
        let mut program = Program::load(&image)?;
        let offset = |n: usize| (image.base + image.main.fields[n].offset) as usize;
        for day in [1, 2] {
            program.arena_mut()[offset(0)] = day;
            program.scan(1.)?;
            let ms = i64::from(day - 1) * 86_400_000;
            assert_eq!(
                &program.arena()[offset(1)..offset(1) + 8],
                &(ms as f64).to_le_bytes()
            );
            assert_eq!(
                &program.arena()[offset(2)..offset(2) + 8],
                &((ms + 1) * 1_000_000).to_le_bytes()
            );
        }
        program.arena_mut()[offset(0)] = 32;
        let message = program.scan(1.).unwrap_err().to_string();
        assert!(
            message.contains("1970-1-32 is not a date") && message.contains("offset"),
            "{message}"
        );
        Ok(())
    }

    #[test]
    fn dynamic_calendar_values_and_duration_text() -> Result<()> {
        let src = "VAR input:WSTRING[96]; t:TIME; d:DATE; l:LDT; s:STRING[72]; END_VAR
            t:=WSTRING_TO_TIME(input); d:=WSTRING_TO_DATE(input);
            l:=WSTRING_TO_LDT(input); s:=TIME_TO_STRING(t);";
        let image = Compiler::default()
            .compile(&src.encode_utf16().collect::<Vec<_>>())
            .unwrap();
        let mut program = Program::load(&image)?;
        let offset = |n: usize| (image.base + image.main.fields[n].offset) as usize;
        for (text, time, date, long, expected) in [
            (
                "T# -1m 0.03125ms",
                -60000.03125f64,
                0f64,
                0i64,
                "T#-1m0.03125ms",
            ),
            ("2.003ms + 5s", 5002.003, 0., 0, "T#5s2.003ms"),
            ("0.0078125ms", 0.0078125, 0., 0, "T#0.007813ms"),
            ("0.0000005ms", 0.0000005, 0., 0, "T#0ms"),
            ("  d#1970-01-02 ", 0., 86400000., 0, "T#0ms"),
            (
                "LDT#1970-01-01-00:00:01.000000001",
                0.,
                0.,
                1000000001,
                "T#0ms",
            ),
            ("2024-02-30", 0., 0., 0, "T#0ms"),
        ] {
            let words: Vec<u8> = std::iter::once(text.len() as u16)
                .chain(text.encode_utf16())
                .flat_map(u16::to_le_bytes)
                .collect();
            program.arena_mut()[offset(0)..offset(0) + words.len()].copy_from_slice(&words);
            program.scan(1.)?;
            for (index, value) in [
                (1, time.to_le_bytes()),
                (2, date.to_le_bytes()),
                (3, long.to_le_bytes()),
            ] {
                assert_eq!(
                    &program.arena()[offset(index)..offset(index) + 8],
                    &value,
                    "{text}"
                );
            }
            let actual = &program.arena()[offset(4)..];
            assert_eq!(actual[0] as usize, expected.len());
            for (index, byte) in expected.bytes().enumerate() {
                assert_eq!(actual[2 + 2 * index], byte);
            }
        }
        assert_eq!(parse_time(&[2, 0, 0, 0], 0, 0, 2), None);
        assert_eq!(parse_time(&[2, 0, 0, 0, 0, 0], 0, 0, 1), None);
        Ok(())
    }

    #[test]
    fn shortest_real_text_and_clipped_stores() -> Result<()> {
        let src = "VAR value:LREAL; s:STRING[32]; t:WSTRING[3]; guard:DINT; END_VAR
            s:=LREAL_TO_STRING(value); t:=TO_WSTRING(value); guard:=77;";
        let image = Compiler::default()
            .compile(&src.encode_utf16().collect::<Vec<_>>())
            .unwrap();
        let mut program = Program::load(&image)?;
        let offset = |n: usize| (image.base + image.main.fields[n].offset) as usize;
        for (value, expected) in [
            (0., "0"),
            (-0., "0"),
            (f64::INFINITY, "inf"),
            (f64::NEG_INFINITY, "-inf"),
            (f64::NAN, "nan"),
            (1e-6, "0.000001"),
            (1e-7, "1e-7"),
            (1e20, "100000000000000000000"),
            (1e21, "1e+21"),
            (f64::from_bits(1), "5e-324"),
            (f64::MAX, "1.7976931348623157e+308"),
            (
                f64::from_bits(1_000_000_000_000_000f64.to_bits() + 2),
                "1000000000000000.2",
            ),
            (f64::from(0.1f32), "0.10000000149011612"),
        ] {
            program.arena_mut()[offset(0)..offset(0) + 8].copy_from_slice(&value.to_le_bytes());
            program.scan(1.)?;
            for (index, cap) in [(1, 32), (2, 3)] {
                let bytes = &program.arena()[offset(index)..];
                let n = u16::from_le_bytes(bytes[..2].try_into().unwrap()) as usize;
                let text: Vec<u16> = bytes[2..2 + n * 2]
                    .as_chunks::<2>()
                    .0
                    .iter()
                    .map(|u| u16::from_le_bytes(*u))
                    .collect();
                assert_eq!(
                    String::from_utf16(&text).unwrap(),
                    &expected[..cap.min(expected.len())]
                );
            }
            assert_eq!(program.arena()[offset(3)], 77);
        }
        Ok(())
    }

    #[test]
    fn nested_text_values_preserve_source_order_and_width() -> Result<()> {
        let src = r#"VAR n:DINT; d:TIME; b:BOOL; i:INT; j:DINT; s:STRING; END_VAR
            i:=i+1;
            n:=STRING_TO_DINT(MID(CONCAT('x',INT_TO_STRING(i),'2'),LIMIT(0,i+1,14),2));
            d:=STRING_TO_TIME(CONCAT(INT_TO_STRING(i),'ms'));
            b:=WSTRING_TO_BOOL(SEL(i=1,"FALSE","TRUE"));
            FOR j:=1 TO 3 DO s:=TIME_TO_STRING(d); END_FOR;"#;
        let image = Compiler::default()
            .compile(&src.encode_utf16().collect::<Vec<_>>())
            .unwrap();
        let mut program = Program::load(&image)?;
        let offset = |i: usize| image.base as usize + image.main.fields[i].offset as usize;
        for i in 1..=3 {
            program.scan(1.)?;
            let memory = program.arena();
            assert_eq!(
                i32::from_le_bytes(memory[offset(0)..offset(0) + 4].try_into().unwrap()),
                i * 10 + 2
            );
            assert_eq!(
                f64::from_le_bytes(memory[offset(1)..offset(1) + 8].try_into().unwrap()),
                f64::from(i)
            );
            assert_eq!(memory[offset(2)], u8::from(i == 1));
            assert_eq!(
                i32::from_le_bytes(memory[offset(4)..offset(4) + 4].try_into().unwrap()),
                4
            );
        }
        Ok(())
    }

    #[test]
    fn math_in_block_and_program() -> Result<()> {
        let src = "FUNCTION_BLOCK Angle VAR_OUTPUT value : REAL; END_VAR
                    value := SIN(0.0) + COS(0.0); END_FUNCTION_BLOCK
                    VAR result, product, quotient : LREAL; f : Angle; END_VAR f();
                    result := EXPT(2.0, 10.0) + f.value;
                    product := 8.3 * LN(5.7); quotient := LN(2.3) / 1.8;";
        let image = Compiler::default()
            .compile(&src.encode_utf16().collect::<Vec<_>>())
            .unwrap();
        let mut program = Program::load(&image)?;
        program.scan(1.)?;
        for (field, expected) in
            image
                .main
                .fields
                .iter()
                .zip([1025., 14.445869251176187, 0.46272729051950223])
        {
            let base = image.base as usize + field.offset as usize;
            assert_eq!(
                f64::from_le_bytes(program.arena()[base..base + 8].try_into().unwrap()),
                expected
            );
        }
        Ok(())
    }
}
