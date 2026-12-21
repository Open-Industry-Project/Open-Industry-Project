use super::*;

fn unpack(words: impl IntoIterator<Item = i64>) -> String {
    let bytes = words
        .into_iter()
        .flat_map(i64::to_le_bytes)
        .take_while(|b| *b != 0)
        .collect();
    String::from_utf8(bytes).unwrap()
}

#[test]
fn packed_words_join_at_chunk_boundaries() {
    let text = "123456781234567812345678123456789a";
    let words = (0..4).flat_map(|i| {
        let mut out = Chunk::new(i);
        out.append(&text[..17]);
        out.append(&text[17..]);
        out.words
    });
    assert_eq!(unpack(words), text);
    assert_eq!(format_time(0., u32::MAX), [0; 4]);
}

#[test]
fn reals_keep_the_shortest_decimal_and_special_values() {
    for (value, expected) in [
        (0., "0"),
        (-0., "0"),
        (1.2345678901234567, "1.2345678901234567"),
        (1e21, "1e+21"),
        (1e-7, "1e-7"),
        (f64::NAN, "nan"),
        (f64::INFINITY, "inf"),
        (f64::NEG_INFINITY, "-inf"),
    ] {
        assert_eq!(unpack(format_real(value)), expected);
    }
}

#[test]
fn milliseconds_round_before_text_conversion() {
    for (value, expected) in [
        (-60_000.031_25, "T#-1m0.03125ms"),
        (0.0078125, "T#0.007813ms"),
        (0.0000005, "T#0ms"),
        (0.0000005000000001, "T#0.000001ms"),
        (90_061_002.5, "T#1d1h1m1s2.5ms"),
        (f64::NAN, "T#0ms"),
    ] {
        assert_eq!(unpack((0..4).flat_map(|i| format_time(value, i))), expected);
    }
}

#[test]
fn parses_only_the_validated_utf16_prefix() {
    let mut data = vec![34, 4, 0];
    data.extend("1.5s and padding".encode_utf16().flat_map(u16::to_le_bytes));
    assert_eq!(parse_time(&data, 0, 1, 4), Some(1500f64.to_bits() as i64));
    assert_eq!(parse_time(&data, 4, 1, 4), Some(1_500_000_000));
    assert_eq!(parse_time(&data, 4, 1, 3), None);
    assert_eq!(parse_time(&data, 0, 1, 65_536), None);
    assert_eq!(parse_time(&data[..10], 0, 1, 4), None);
    assert_eq!(parse_time(&data, 0, u32::MAX, 4), None);
}
