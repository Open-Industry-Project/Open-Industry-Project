use super::*;

fn point(area: Area, byte: u16, kind: Kind) -> Point {
    Point {
        area,
        byte,
        bit: (kind == Kind::Bool).then_some(5),
        kind,
    }
}

fn ack(req: &[u8], data: &[u8]) -> Vec<u8> {
    let [hi, lo] = (data.len() as u16).to_be_bytes();
    let mut response = vec![
        0x32, 3, 0, 0, req[4], req[5], 0, 2, hi, lo, 0, 0, req[10], req[11],
    ];
    response.extend_from_slice(data);
    response
}

#[test]
fn stream_splits_coalesced_packets_and_caps_unfinished_messages() {
    let mut s = Stream::default();
    let mut bytes = vec![
        3, 0, 0, 11, 6, 0xd0, 0, 1, 0, 0, 0, 3, 0, 0, 9, 2, 0xf0, 0, 0x32, 3,
    ];
    bytes.extend_from_slice(&[3, 0, 0, 9, 2, 0xf0, 0x80, 7, 8]);
    let mut frames = 0;
    for chunk in bytes.chunks(3) {
        s.push(chunk, |frame| {
            assert_eq!(
                frame,
                if frames == 0 {
                    Frame::Confirm
                } else {
                    Frame::Pdu(&[0x32, 3, 7, 8])
                }
            );
            frames += 1;
        })
        .unwrap();
    }
    assert_eq!(frames, 2);
    frame(&vec![0; 32768], &mut bytes).unwrap();
    bytes[6] = 0;
    s.push(&bytes, |_| panic!()).unwrap();
    assert_eq!(s.push(&bytes, |_| panic!()), Err(Error::Limit));
}

#[test]
fn sparse_addresses_stay_in_point_order_after_renegotiation() {
    let mut poll = Poller::new(
        vec![],
        vec![
            point(Area::Db(65535), 65532, Kind::Dint),
            point(Area::Q, 1, Kind::Bool),
            point(Area::Db(3), 0, Kind::Int),
        ],
    )
    .unwrap();
    let mut req = Vec::new();
    for size in [240, 960, 240] {
        poll.begin(size).unwrap();
        assert_eq!(poll.request(&mut req), Ok(Some(Operation::Read)));
        assert_eq!(
            poll.current_items()
                .iter()
                .map(|i| i.area)
                .collect::<Vec<_>>(),
            [Area::Q, Area::Db(3), Area::Db(65535)]
        );
        assert_eq!(&req[42..], &[255, 255, 0x84, 7, 255, 224]);
        let res = ack(
            &req,
            &[
                255, 4, 0, 8, 32, 0, 255, 4, 0, 16, 255, 254, 255, 4, 0, 32, 0, 0, 1, 2,
            ],
        );
        poll.accept(&res).unwrap();
        assert_eq!(poll.outputs(), [258.0, 1.0, -2.0]);
        assert_eq!(poll.request(&mut req), Ok(None));
    }
}

#[test]
fn large_poll_is_atomic_including_points_crossing_pdu_boundaries() {
    let points = (0..10_000)
        .map(|i| point(Area::Q, i * 4, Kind::Dint))
        .collect();
    let mut poll = Poller::new(vec![], points).unwrap();
    let mut req = Vec::new();
    for value in [1, 2, 3] {
        poll.begin(240).unwrap();
        let mut jobs = 0;
        while let Some(op) = poll.request(&mut req).unwrap() {
            jobs += 1;
            assert_eq!(op, Operation::Read);
            if value == 2 && jobs == 173 {
                assert_eq!(
                    poll.accept(&ack(&req, &[5, 0, 0, 0])),
                    Err(Error::Item(0, 5))
                );
                break;
            }
            let item = poll.current_items()[0];
            let [hi, lo] = ((item.length * 8) as u16).to_be_bytes();
            let mut data = vec![255, 4, hi, lo];
            for j in 0..item.length {
                let at = usize::from(item.byte) + j;
                data.push(((at / 4) as i32 + value).to_be_bytes()[at % 4]);
            }
            let res = ack(&req, &data);
            assert!(res.len() <= 240);
            poll.accept(&res).unwrap();
        }
        assert_eq!(jobs, if value == 2 { 173 } else { 181 });
        for (i, n) in poll.outputs().iter().enumerate() {
            assert_eq!(*n, i as f64 + if value == 3 { 3.0 } else { 1.0 });
        }
    }
}

#[test]
fn write_jobs_snapshot_latches_and_respect_both_limits() {
    let points = (0..10_000).map(|i| point(Area::I, i, Kind::Bool)).collect();
    let mut poll = Poller::new(points, vec![]).unwrap();
    let mut req = Vec::new();
    poll.inputs()[9999] = 1.0;
    poll.begin(240).unwrap();
    assert_eq!(poll.request(&mut req), Ok(Some(Operation::Write)));
    assert_eq!(poll.current_items()[0].byte, 9999);
    assert_eq!(poll.accept(&ack(&req, &[5])), Err(Error::Item(0, 5)));
    poll.inputs().fill(1.0);
    for (pdu, width, value) in [(240, 12, 1), (960, 20, 0)] {
        poll.begin(pdu).unwrap();
        poll.inputs().fill(0.0);
        let mut seen = 0;
        while let Some(op) = poll.request(&mut req).unwrap() {
            assert_eq!(op, Operation::Write);
            assert!(req.len() <= pdu);
            let n = poll.current_items().len();
            assert_eq!(n, width.min(10_000 - seen));
            let start = 12 + n * 12;
            for i in 0..n {
                assert_eq!(req[start + 6 * i + 4], value);
            }
            seen += n;
            poll.accept(&ack(&req, &[255; 20][..n])).unwrap();
        }
        assert_eq!(seen, 10_000);
    }
}

#[test]
fn refuse_unaddressable_points_and_inconsistent_replies() {
    assert!(Poller::new(vec![point(Area::I, 65534, Kind::Dint)], vec![]).is_err());
    assert!(Poller::new(vec![], vec![point(Area::Db(0), 0, Kind::Byte)]).is_err());
    let mut poll = Poller::new(vec![], vec![point(Area::Q, 1, Kind::Byte)]).unwrap();
    let mut req = Vec::new();
    poll.begin(240).unwrap();
    poll.request(&mut req).unwrap();
    assert_eq!(poll.request(&mut req), Err(Error::Sequence));
    let mut res = ack(&req, &[255, 4, 0, 8, 6]);
    res[9] = 4;
    assert_eq!(poll.accept(&res), Err(Error::BadLengths));
    poll.begin(240).unwrap();
    poll.request(&mut req).unwrap();
    assert_eq!(poll.accept(&res), Err(Error::Reference));
    assert_eq!(poll.outputs(), [0.0]);
}

#[test]
fn integers_round_ties_up_and_reals_keep_signed_zero() {
    let mut out = Vec::new();
    Kind::Int.encode(-2.5, &mut out);
    Kind::Dint.encode(1e30, &mut out);
    Kind::Real.encode(-0.0, &mut out);
    Kind::Byte.encode(f64::INFINITY, &mut out);
    assert_eq!(out, [255, 254, 127, 255, 255, 255, 128, 0, 0, 0, 0]);
}
