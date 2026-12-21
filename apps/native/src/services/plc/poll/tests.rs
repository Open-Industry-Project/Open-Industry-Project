use super::*;

#[test]
fn register_images_match_client_word_order_rounding_and_bit_latches() {
    let mut points = json!([
        {"tag":"a","area":"holdingRegister","register":12,"words":1,"bit":0},
        {"tag":"b","area":"holdingRegister","register":12,"words":1,"bit":15},
        {"tag":"x","area":"holdingRegister","register":13,"words":1,"type":"INT"},
        {"tag":"y","area":"holdingRegister","register":14,"words":1,"type":"UINT"},
        {"tag":"z","area":"holdingRegister","register":15,"words":2,"type":"DINT"},
        {"tag":"f","area":"holdingRegister","register":17,"words":2,"type":"REAL"}
    ]);
    for mut p in points.as_array().unwrap().clone() {
        p["area"] = "inputRegister".into();
        points.as_array_mut().unwrap().push(p);
    }
    let (mut write, read) = registers::blocks(&points).unwrap();
    let mut words = vec![0; write.count];
    write.latch(
        &json!({"a":true,"b":true,"x":-3.5,"y":1e9,"z":-65538,"f":-2.5}),
        &mut words,
    );
    write.latch(&json!({"a":false}), &mut words);
    assert_eq!(words, [0x8000, 0xfffd, 0xffff, 0xfffe, 0xfffe, 0, 0xc020]);
    assert_eq!(
        read.outputs(&words),
        json!({"a":false,"b":true,"x":-3,"y":65535,"z":-65538,"f":-2.5})
    );
    points[1]["tag"] = "a".into();
    assert!(registers::blocks(&points).is_none());
    points[1]["tag"] = "b".into();
    points[0]["bit"] = 15.into();
    assert!(registers::blocks(&points).is_none());
    points[0]["bit"] = 16.into();
    assert!(registers::blocks(&points).is_none());
    points[0]["bit"] = 0.into();
    points[5]["register"] = 65535.into();
    assert!(registers::blocks(&points).is_none());
}

#[test]
fn status_heartbeats_omit_a_stable_image_but_watchdog_transitions_publish_it() {
    let now = Instant::now();
    let mut state = State {
        stats: Stats::default(),
        answer: Some(now),
        connected: true,
        refusing: false,
        stale: false,
        error: None,
        failure: Value::Null,
        outputs: json!({"z":42}),
        off: json!({"z":0}),
        sent: None,
        dirty: true,
    };
    assert_eq!(state.event(0, 1, now).unwrap()["outputs"]["z"], 42);
    assert!(state.event(0, 1, now + PERIOD).is_none());
    let event = state.event(0, 1, now + Duration::from_millis(200)).unwrap();
    assert!(event.get("outputs").is_none());
    assert_eq!(event["sinceLastRequestMs"], 200);
    let deadline = now + WATCHDOG + PERIOD;
    assert_eq!(state.event(0, 1, deadline).unwrap()["outputs"]["z"], 0);
    state.answer = Some(deadline);
    assert_eq!(state.event(0, 1, deadline).unwrap()["outputs"]["z"], 42);
}

fn frame(stream: &mut TcpStream) -> Vec<u8> {
    let mut bytes = vec![0; 7];
    stream.read_exact(&mut bytes).unwrap();
    assert_eq!(bytes[2..5], [0, 0, 0]);
    bytes.resize(6 + bytes[5] as usize, 0);
    stream.read_exact(&mut bytes[7..]).unwrap();
    bytes
}

fn local_pair() -> (TcpStream, TcpStream) {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let sender = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
    let (peer, _) = listener.accept().unwrap();
    for socket in [&sender, &peer] {
        socket.set_nodelay(true).unwrap();
        socket
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
    }
    (sender, peer)
}

#[test]
fn modbus_transfers_ten_thousand_double_words_across_odd_packet_boundaries() {
    const N: usize = 10_000;
    const WORDS: usize = 2 * N;
    let mut points = Vec::with_capacity(2 * N);
    let mut tags = json!({});
    for i in 0..N {
        let tag = format!("Seen[{i}]");
        tags[&tag] = (i as i32 - 100_000).into();
        points.push(
            json!({"tag":tag,"area":"holdingRegister","register":2*i,"words":2,"type":"DINT"}),
        );
        points.push(json!({"tag":format!("Drive[{i}]"),"area":"inputRegister","register":2*i,"words":2,"type":"DINT"}));
    }
    let (mut write, read) = registers::blocks(&Value::Array(points)).unwrap();
    let mut holding = vec![0; write.count];
    write.latch(&tags, &mut holding);
    write.latch(&json!({"Seen[9999]":70001}), &mut holding);
    let (stream, mut peer) = local_pair();
    let worker = thread::spawn(move || {
        let mut client = Client {
            stream,
            unit: 1,
            tid: 0,
        };
        let mut stats = Stats::default();
        let mut inputs = vec![0; read.count];
        client
            .poll(&mut stats, write.first, &holding, read.first, &mut inputs)
            .unwrap();
        assert_eq!(stats.requests[&16], WORDS.div_ceil(123) as u64);
        assert_eq!(stats.requests[&4], WORDS.div_ceil(125) as u64);
        let received = read.outputs(&inputs);
        for i in 0..N {
            assert_eq!(
                received[format!("Drive[{i}]")],
                if i == N - 1 {
                    70001
                } else {
                    i as i32 - 100_000
                }
            );
        }
    });
    // Mirror words at the peer. A pair can straddle different boundaries
    // on the read and write paths.
    let mut image = vec![0u8; 2 * WORDS];
    for (fc, limit) in [(16, 123), (4, 125)] {
        for offset in (0..WORDS).step_by(limit) {
            let request = frame(&mut peer);
            assert_eq!(request[7], fc);
            assert_eq!(
                u16::from_be_bytes([request[8], request[9]]) as usize,
                offset
            );
            let n = limit.min(WORDS - offset);
            assert_eq!(u16::from_be_bytes([request[10], request[11]]) as usize, n);
            let span = &mut image[2 * offset..2 * (offset + n)];
            let mut reply = request[..8].to_vec();
            if fc == 16 {
                span.copy_from_slice(&request[13..]);
                reply.extend_from_slice(&request[8..12]);
            } else {
                reply.push((2 * n) as u8);
                reply.extend_from_slice(span);
            }
            reply[5] = (reply.len() - 6) as u8;
            peer.write_all(&reply).unwrap();
        }
    }
    worker.join().unwrap();
}

#[test]
fn slmp_transfers_ten_thousand_packed_bits_each_way() {
    const N: usize = 10_000;
    let mut points = Vec::with_capacity(2 * N);
    let mut tags = json!({});
    for i in 0..N {
        let tag = format!("Seen[{i}]");
        tags[&tag] = (i % 3 == 0).into();
        points.push(json!({"tag":tag,"code":144,"number":i,"dir":"toPlc","type":"BOOL"}));
        points.push(json!({"tag":format!("Drive[{i}]"),"code":157,"number":i,"dir":"fromPlc","type":"BOOL"}));
    }
    let (mut write, read, plan) = slmp::Plan::bind(&Value::Array(points)).unwrap();
    let mut values = vec![0; write.count];
    write.latch(&tags, &mut values);
    let (mut stream, mut peer) = local_pair();
    let worker = thread::spawn(move || {
        let mut stats = Stats::default();
        let mut inputs = vec![0; read.count];
        plan.poll(
            &mut stream,
            &mut stats,
            &values,
            &write.supplied,
            &mut inputs,
        )
        .unwrap();
        let received = read.outputs(&inputs);
        for i in 0..N {
            assert_eq!(received[format!("Drive[{i}]")], i % 3 == 0);
        }
    });
    let mut packed = vec![0u8; N / 2];
    for (command, device) in [(0x14, 144), (4, 157)] {
        for offset in (0..N).step_by(1024) {
            let mut request = [0; 21];
            peer.read_exact(&mut request).unwrap();
            assert_eq!(request[11..15], [1, command, 1, 0]);
            assert_eq!(request[18], device);
            assert_eq!(
                u16::from_le_bytes([request[15], request[16]]) as usize,
                offset
            );
            let n = 1024.min(N - offset);
            assert_eq!(u16::from_le_bytes([request[19], request[20]]) as usize, n);
            let span = &mut packed[offset / 2..(offset + n) / 2];
            let mut reply = vec![0xd0, 0, 0, 0xff, 0xff, 3, 0, 0, 0, 0, 0];
            if command == 0x14 {
                peer.read_exact(span).unwrap();
                for j in 0..n {
                    let mask = if j % 2 == 0 { 0x10 } else { 1 };
                    assert_eq!(span[j / 2] & mask != 0, (offset + j) % 3 == 0);
                }
            } else {
                reply.extend_from_slice(span);
            }
            let len = (reply.len() - 9) as u16;
            reply[7..9].copy_from_slice(&len.to_le_bytes());
            peer.write_all(&reply).unwrap();
        }
    }
    worker.join().unwrap();
}

#[test]
fn slmp_only_writes_supplied_points_and_merges_small_read_gaps() {
    let points = json!([
        {"tag":"M10","code":144,"number":10,"dir":"toPlc","type":"BOOL"},
        {"tag":"M11","code":144,"number":11,"dir":"toPlc","type":"BOOL"},
        {"tag":"M12","code":144,"number":12,"dir":"toPlc","type":"BOOL"},
        {"tag":"M13","code":144,"number":13,"dir":"toPlc","type":"BOOL"},
        {"tag":"Y0","code":157,"number":0,"dir":"fromPlc","type":"BOOL"},
        {"tag":"Y3","code":157,"number":3,"dir":"fromPlc","type":"BOOL"},
        {"tag":"D50","code":168,"number":50,"dir":"fromPlc","type":"DINT"}
    ]);
    let (mut write, read, plan) = slmp::Plan::bind(&points).unwrap();
    let mut values = vec![0; write.count];
    write.latch(&json!({"M10":true,"M11":true,"M13":false}), &mut values);
    let server = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let address = server.local_addr().unwrap();
    let worker = thread::spawn(move || {
        let mut stream = TcpStream::connect(address).unwrap();
        let mut stats = Stats::default();
        let mut inputs = vec![0; read.count];
        plan.poll(
            &mut stream,
            &mut stats,
            &values,
            &write.supplied,
            &mut inputs,
        )
        .unwrap();
        assert_eq!(
            read.outputs(&inputs),
            json!({"Y0":false,"Y3":true,"D50":-65538})
        );
        let second = plan.poll(
            &mut stream,
            &mut stats,
            &values,
            &write.supplied,
            &mut inputs,
        );
        assert!(matches!(second,Err(Failure::Refused(msg)) if msg.contains("0xC056")));
        assert_eq!(stats.exceptions, 1);
        assert_eq!(stats.requests[&0x0401], 2);
        assert_eq!(stats.requests[&0x1401], 3);
    });
    let (mut peer, _) = server.accept().unwrap();
    peer.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
    let mut exchange = |expected: &[u8], response: &[u8]| {
        let mut header = [0; 9];
        peer.read_exact(&mut header).unwrap();
        assert_eq!(&header[..7], &[0x50, 0, 0, 0xff, 0xff, 3, 0]);
        let mut received = vec![0; u16::from_le_bytes([header[7], header[8]]) as usize];
        peer.read_exact(&mut received).unwrap();
        assert_eq!(&received[..2], &[16, 0]);
        assert_eq!(&received[2..], expected);
        header[0] = 0xd0;
        header[7] = response.len() as u8;
        peer.write_all(&header).unwrap();
        peer.write_all(response).unwrap();
    };
    let first = [1, 0x14, 1, 0, 10, 0, 0, 144, 2, 0, 0x11];
    exchange(&first, &[0, 0]);
    exchange(&[1, 0x14, 1, 0, 13, 0, 0, 144, 1, 0, 0], &[0, 0]);
    exchange(&[1, 4, 1, 0, 0, 0, 0, 157, 4, 0], &[0, 0, 0, 1]);
    exchange(
        &[1, 4, 0, 0, 50, 0, 0, 168, 2, 0],
        &[0, 0, 254, 255, 254, 255],
    );
    exchange(&first, &[0x56, 0xc0]);
    worker.join().unwrap();
}

fn respond(stream: &mut TcpStream, request: &[u8], pdu: &[u8]) {
    let mut header = request[..7].to_vec();
    header[5] = pdu.len() as u8 + 1;
    stream.write_all(&header[..3]).unwrap();
    stream.write_all(&header[3..]).unwrap();
    stream.write_all(pdu).unwrap();
}

#[test]
fn wide_blocks_split_at_protocol_limits_and_exceptions_abort_the_cycle() {
    let server = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let address = server.local_addr().unwrap();
    let worker = thread::spawn(move || {
        let stream = TcpStream::connect(address).unwrap();
        let mut client = Client {
            stream,
            unit: 5,
            tid: 65534,
        };
        let mut stats = Stats::default();
        let mut read = vec![0; 126];
        client
            .poll(&mut stats, 2, &[73; 124], 4, &mut read)
            .unwrap();
        assert_eq!(read[0], 0x101);
        assert_eq!(read[125], 0x202);
        assert!(matches!(
            client.poll(&mut stats, 0, &[], 4, &mut read),
            Err(Failure::Refused(_))
        ));
        assert_eq!(stats.exceptions, 1);
        assert_eq!(stats.requests[&4], 3);
    });
    let (mut peer, _) = server.accept().unwrap();
    peer.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
    for (fc, first, n) in [(16, 2, 123), (16, 125, 1), (4, 4, 125), (4, 129, 1)] {
        let request = frame(&mut peer);
        assert_eq!(&request[6..12], &[5, fc, 0, first, 0, n]);
        if fc == 16 {
            assert_eq!(request[12], n * 2);
            assert_eq!(&request[13..15], &[0, 73]);
            respond(&mut peer, &request, &request[7..12]);
        } else {
            let mut bytes = vec![4, n * 2];
            bytes.resize(2 + 2 * n as usize, if n == 125 { 1 } else { 2 });
            respond(&mut peer, &request, &bytes);
        }
    }
    let request = frame(&mut peer);
    respond(&mut peer, &request, &[0x84, 2]);
    worker.join().unwrap();
}

#[test]
fn slmp_recovers_from_an_unanswered_poll_on_a_new_stream() {
    let (page, rx) = Page::new("local");
    let server = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let port = server.local_addr().unwrap().port();
    let data = json!({"link":1,"port":port,"protocol":"slmp","points":[
        {"tag":"Y0","code":157,"number":0,"dir":"fromPlc","type":"BOOL"}
    ]});
    page.plc
        .lock()
        .unwrap()
        .allowed
        .insert(format!("Connect to a PLC at 127.0.0.1:{port}?"));
    let (link, id) = page.reserve_link("poll", &data).unwrap();
    assert_eq!(page.approve_link("poll", &data, link, id)["id"], id);
    server.set_nonblocking(true).unwrap();
    let accept = || {
        let until = Instant::now() + Duration::from_secs(5);
        loop {
            if let Ok((stream, _)) = server.accept() {
                stream.set_nonblocking(false).unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(3)))
                    .unwrap();
                return stream;
            }
            assert!(Instant::now() < until, "SLMP client did not reconnect");
            thread::sleep(Duration::from_millis(10));
        }
    };
    let wait = |stale: bool| {
        let until = Instant::now() + Duration::from_secs(4);
        loop {
            let event = rx
                .recv_timeout(until.saturating_duration_since(Instant::now()))
                .unwrap();
            let state = &event[1];
            if !state["sinceLastRequestMs"].is_null() && state["stale"] == stale {
                assert_eq!(state["outputs"]["Y0"], !stale);
                break;
            }
        }
    };
    let answer = |peer: &mut TcpStream| {
        let mut request = [0; 21];
        peer.read_exact(&mut request).unwrap();
        assert_eq!(request[11..15], [1, 4, 1, 0]);
        peer.write_all(&[0xd0, 0, 0, 0xff, 0xff, 3, 0, 3, 0, 0, 0, 0x10])
            .unwrap();
    };
    let mut first = accept();
    answer(&mut first);
    wait(false);
    first.read_exact(&mut [0; 21]).unwrap();
    wait(true);
    let mut next = accept();
    answer(&mut next);
    wait(false);
    page.plc_command("disconnect", &data);
}

#[test]
fn approved_link_polls_without_editor_ticks_and_shuts_off_when_silent() {
    let (page, rx) = Page::new("local");
    let server = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let port = server.local_addr().unwrap().port();
    let data = json!({"link":4,"port":port,"protocol":"modbus-tcp-client","unitId":3,"initial":{"a":true},"points":[
        {"tag":"a","area":"holdingRegister","register":9,"words":1,"bit":3},
        {"tag":"b","area":"inputRegister","register":7,"words":1,"bit":5}
    ]});
    page.plc
        .lock()
        .unwrap()
        .allowed
        .insert(format!("Connect to a PLC at 127.0.0.1:{port}?"));
    let (link, id) = page.reserve_link("poll", &data).unwrap();
    assert_eq!(page.approve_link("poll", &data, link, id)["id"], id);
    let (mut peer, _) = server.accept().unwrap();
    peer.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
    let wait_for = |stale: bool| {
        let until = Instant::now() + Duration::from_secs(4);
        loop {
            let event = rx
                .recv_timeout(until.saturating_duration_since(Instant::now()))
                .unwrap();
            let update = &event[1];
            assert_eq!(event[0], "poll");
            assert_eq!(update["id"], id);
            if !update["sinceLastRequestMs"].is_null() && update["stale"] == stale {
                return update.clone();
            }
        }
    };
    let request = frame(&mut peer);
    assert_eq!(&request[6..], &[3, 16, 0, 9, 0, 1, 2, 0, 8]);
    page.plc_command("pollTags", &json!({"id":id,"tags":{"a":false}}));
    page.plc_command("pollTags", &json!({"id":id+1,"tags":{"a":true}}));
    respond(&mut peer, &request, &request[7..12]);
    let request = frame(&mut peer);
    assert_eq!(&request[6..], &[3, 4, 0, 7, 0, 1]);
    respond(&mut peer, &request, &[4, 2, 0, 32]);
    assert_eq!(wait_for(false)["outputs"]["b"], true);
    let request = frame(&mut peer);
    assert_eq!(&request[13..], &[0, 0]);
    let stale = wait_for(true);
    assert_eq!(stale["outputs"]["b"], false);
    assert!(stale["sinceLastRequestMs"].as_u64().unwrap() >= 1000);
    page.plc_command("disconnect", &data);
    assert!(!page.current(link, id));
    assert!(page.plc.lock().unwrap().pollers.is_empty());
}
