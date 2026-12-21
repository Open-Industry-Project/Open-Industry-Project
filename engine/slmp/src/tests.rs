use super::*;

fn point(device: u8, number: u32, words: usize, write: bool) -> Point {
    Point {
        device,
        number,
        bits: device != 0xa8,
        words,
        write,
    }
}

fn answer(code: u16, data: &[u8]) -> Vec<u8> {
    let mut frame = vec![0xd0, 0, 0, 0xff, 0xff, 3, 0];
    frame.extend(((2 + data.len()) as u16).to_le_bytes());
    frame.extend(code.to_le_bytes());
    frame.extend(data);
    frame
}

#[test]
fn unordered_cells_write_only_supplied_addresses_and_gather_reads_in_declared_order() {
    let plan = Plan::bind(&[
        point(0xa8, 50, 2, false),
        point(0x90, 13, 1, true),
        point(0x9d, 3, 1, false),
        point(0x90, 10, 1, true),
        point(0x90, 12, 1, true),
        point(0x9d, 0, 1, false),
        point(0x90, 11, 1, true),
        point(0x90, 15, 1, true),
    ])
    .unwrap();
    let flags = [true, true, false, true, true];
    let mut words = [0; 4];
    let mut packet = [0xff; MAX_REQUEST];
    let mut at = 0;
    let mut next = || plan.next(&mut at, &flags).unwrap();
    for (number, count, bits) in [(10, 2, 0x11), (13, 1, 0), (15, 1, 0x10)] {
        let batch = next();
        let n = plan.request(&batch, &[0, 1, 1, 1, 1], &mut packet);
        assert_eq!(
            &packet[..n],
            &[
                0x50, 0, 0, 0xff, 0xff, 3, 0, 13, 0, 16, 0, 1, 0x14, 1, 0, number, 0, 0, 0x90,
                count, 0, bits
            ]
        );
        plan.accept(&batch, &answer(0, &[]), &mut words).unwrap();
    }
    let y = next();
    assert_eq!((y.item.device, y.item.number, y.item.points), (0x9d, 0, 4));
    plan.accept(&y, &answer(0, &[0, 1]), &mut words).unwrap();
    let d = next();
    assert_eq!((d.item.device, d.item.number, d.item.points), (0xa8, 50, 2));
    plan.accept(&d, &answer(0, &[0xfe, 0xff, 0xfe, 0xff]), &mut words)
        .unwrap();
    assert_eq!(words, [0xfffe, 0xfffe, 1, 0]);
    assert!(plan.next(&mut at, &flags).is_none());
}

#[test]
fn invalid_addresses_types_overlap_and_raw_writes_fail_before_sending() {
    let high = point(0xa8, 0xffffff, 2, false);
    assert!(matches!(Plan::bind(&[high]), Err(Error::Address)));
    let first = point(0xa8, 0xfffffe, 2, true);
    let last = point(0xa8, 0xffffff, 1, false);
    assert!(Plan::bind(&[first]).is_ok());
    assert!(matches!(Plan::bind(&[first, last]), Err(Error::Overlap)));
    assert!(matches!(
        Plan::bind(&[Point {
            bits: false,
            ..point(0x90, 0, 1, false)
        }]),
        Err(Error::Device)
    ));
    let item = Item {
        device: 0x90,
        bits: true,
        number: 10,
        points: 3,
    };
    let mut buf = [0; MAX_REQUEST];
    assert_eq!(item.request(Some(&[0x10]), &mut buf), Err(Error::Length));
    assert_eq!(
        item.request(Some(&[0x10, 0x20]), &mut buf),
        Err(Error::Bits)
    );
    for points in [0, MAX_BITS + 1] {
        assert_eq!(
            Item { points, ..item }.request(None, &mut buf),
            Err(Error::Count)
        );
    }
}

#[test]
fn refusal_truncation_and_invalid_payloads_leave_input_slots_untouched() {
    let plan = Plan::bind(&[point(0x9d, 7, 1, false)]).unwrap();
    let batch = plan.next(&mut 0, &[]).unwrap();
    let mut words = [1];
    let mut short = answer(0, &[0]);
    short.pop();
    for (frame, expected) in [
        (answer(0xc056, &[1, 2, 3]), Error::Refused(0xc056)),
        (short, Error::Truncated),
        (answer(0, &[]), Error::Length),
        (answer(0, &[0, 0]), Error::Length),
        (answer(0, &[0x80]), Error::Bits),
    ] {
        assert_eq!(plan.accept(&batch, &frame, &mut words), Err(expected));
        assert_eq!(words, [1]);
    }
    assert_eq!(response_size(&[0x50, 0]), Err(Error::Header));
    assert_eq!(
        response_size(&[0xd0, 0, 0, 0xff, 0xff, 3, 0, 0xff, 0xff]),
        Err(Error::Length)
    );
}

#[test]
fn reads_start_and_stop_at_requested_addresses_even_when_a_gap_crosses_the_limit() {
    let points: Vec<_> = (0..955)
        .chain([965, 982, 1000])
        .map(|i| point(0xa8, i, 1, false))
        .collect();
    let plan = Plan::bind(&points).unwrap();
    let mut at = 0;
    for expected in [(0, 955), (965, 18), (1000, 1)] {
        let item = plan.next(&mut at, &[]).unwrap().item;
        assert_eq!((item.number, item.points), expected);
    }
    assert!(plan.next(&mut at, &[]).is_none());
}

#[test]
fn ten_thousand_inputs_and_outputs_reuse_one_packet_and_only_touch_requested_slots() {
    const N: usize = 10_000;
    let points: Vec<_> = (0..N as u32)
        .rev()
        .flat_map(|i| [point(0x90, i, 1, true), point(0x9d, i, 1, false)])
        .collect();
    let plan = Plan::bind(&points).unwrap();
    let words: Vec<_> = (0..N).map(|i| u16::from(i % 7 == 0)).collect();
    let flags = vec![true; N];
    let mut inputs = vec![0; N];
    let mut packet = [0; MAX_REQUEST];
    let mut packed = vec![];
    let mut cursor = 0;
    let mut count = 0;
    while let Some(batch) = plan.next(&mut cursor, &flags) {
        let size = plan.request(&batch, &words, &mut packet);
        let start = batch.item.number as usize;
        assert_eq!(batch.item.points, (N - start).min(MAX_BITS));
        assert_eq!(start, (count % 10) * MAX_BITS);
        if batch.write {
            packed.extend_from_slice(&packet[REQUEST..size]);
        } else {
            let data = &packed[start / 2..(start + batch.item.points) / 2];
            plan.accept(&batch, &answer(0, data), &mut inputs).unwrap();
        }
        count += 1;
    }
    assert_eq!(count, 20);
    assert_eq!(inputs, words);
}
