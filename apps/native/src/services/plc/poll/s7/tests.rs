use super::*;

fn pair() -> (Client, TcpStream) {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let stream = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
    let (peer, _) = listener.accept().unwrap();
    for socket in [&stream, &peer] {
        socket.set_nodelay(true).unwrap();
        socket
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
    }
    (
        Client {
            stream,
            unit: 0,
            tid: 0,
        },
        peer,
    )
}

fn packet(peer: &mut TcpStream) -> Vec<u8> {
    let mut head = [0; 4];
    peer.read_exact(&mut head).unwrap();
    assert_eq!(&head[..2], &[3, 0]);
    let mut frame = vec![0; u16::from_be_bytes([head[2], head[3]]) as usize];
    frame[..4].copy_from_slice(&head);
    peer.read_exact(&mut frame[4..]).unwrap();
    frame
}

fn job(peer: &mut TcpStream) -> Vec<u8> {
    let frame = packet(peer);
    assert_eq!(&frame[4..7], &[2, 0xf0, 0x80]);
    assert!(frame.len() <= 240 + 7);
    frame[7..].to_vec()
}

fn answer(peer: &mut TcpStream, req: &[u8], params: &[u8], data: &[u8], error: u16) {
    let mut reply = vec![
        0x32,
        3,
        0,
        0,
        req[4],
        req[5],
        0,
        params.len() as u8,
        0,
        data.len() as u8,
    ];
    reply.extend(error.to_be_bytes());
    reply.extend(params);
    reply.extend(data);
    // Split the PDU across COTP units, and the first unit across writes.
    let mut last = Vec::new();
    kernel::frame(&reply[2..], &mut last).unwrap();
    peer.write_all(&[3, 0, 0]).unwrap();
    peer.write_all(&[9, 2, 0xf0, 0, 0x32, 3]).unwrap();
    peer.write_all(&last).unwrap();
}

fn table() -> Value {
    let mut points = vec![
        json!({"tag":"bit","dir":"toPlc","area":"I","byte":0,"bit":3,"size":"X","type":"BOOL"}),
        json!({"tag":"word","dir":"toPlc","area":"I","byte":2,"size":"W","type":"INT"}),
        json!({"tag":"absent","dir":"toPlc","area":"I","byte":4,"size":"B","type":"BYTE"}),
        json!({"tag":"high","dir":"fromPlc","area":"DB","db":65535,"byte":65532,"size":"D","type":"DINT"}),
    ];
    for i in 0..23 {
        points.push(json!({"tag":format!("Q{i}"),"dir":"fromPlc","area":"Q","byte":i*10,"size":"B","type":"BYTE"}));
    }
    json!({"protocol":"s7", "rack":1, "slot":2, "points":points})
}

fn negotiate(peer: &mut TcpStream) {
    assert_eq!(packet(peer), kernel::connect(1, 2));
    peer.write_all(&[3, 0, 0, 11, 6, 0xd0, 0, 1, 0, 0, 0])
        .unwrap();
    let setup = job(peer);
    assert_eq!(setup[10], 0xf0);
    answer(peer, &setup, &[0xf0, 0, 0, 1, 0, 1, 0, 240], &[], 0);
}

#[test]
fn watch_only_reads_a_physical_input_without_issuing_any_writes() {
    let mut data = table();
    data["points"].as_array_mut().unwrap().truncate(1);
    data["points"][0]["dir"] = "fromPlc".into();
    let (mut sensors, mut plan) = Plan::bind(&data).unwrap();
    sensors.latch(&json!({"bit":false}));
    plan.snapshot(&sensors);
    assert!(sensors.values.is_empty());
    let (mut client, mut peer) = pair();
    let server = thread::spawn(move || {
        negotiate(&mut peer);
        let req = job(&mut peer);
        assert_eq!(&req[10..12], &[4, 1]);
        assert_eq!(&req[16..24], &[0, 1, 0, 0, 0x81, 0, 0, 0]);
        answer(&mut peer, &req, &[4, 1], &[255, 4, 0, 8, 8], 0);
    });
    let mut stats = Stats::default();
    plan.handshake(&mut client).unwrap();
    assert_eq!(
        plan.poll(&mut client, &mut stats).unwrap(),
        Some(json!({"bit":true}))
    );
    assert_eq!(stats.requests.get(&4), Some(&1));
    assert!(!stats.requests.contains_key(&5));
    server.join().unwrap();
}

#[test]
fn fragmented_late_and_refused_jobs_preserve_the_complete_image() {
    let (mut sensors, mut plan) = Plan::bind(&table()).unwrap();
    sensors.latch(&json!({"bit":true, "unmapped":"ignore"}));
    sensors.latch(&json!({"word":" -3.5 "}));
    plan.snapshot(&sensors);
    assert_eq!(plan.off()["high"], 0);
    let (mut client, mut peer) = pair();
    let server = thread::spawn(move || {
        negotiate(&mut peer);
        for cycle in 0..4 {
            let write = job(&mut peer);
            assert_eq!(&write[10..12], &[5, 2]);
            assert_eq!(&write[36..], &[0, 3, 0, 1, 1, 0, 0, 4, 0, 16, 255, 253]);
            answer(&mut peer, &write, &[5, 2], &[255, 255], 0);
            let q = job(&mut peer);
            assert_eq!(&q[10..12], &[4, 1]);
            assert_eq!(&q[16..24], &[0, 221, 0, 0, 0x82, 0, 0, 0]);
            // A late write answer cannot satisfy the next read.
            answer(&mut peer, &write, &[5, 2], &[255, 255], 0);
            let mut data = vec![255, 4, 6, 232];
            data.resize(225, if cycle < 2 { 7 } else { 19 });
            answer(&mut peer, &q, &[4, 1], &data, 0);
            let db = job(&mut peer);
            assert_eq!(&db[16..24], &[0, 4, 255, 255, 0x84, 7, 255, 224]);
            if cycle == 2 {
                answer(&mut peer, &db, &[4, 0], &[], 0x8104);
            } else {
                answer(
                    &mut peer,
                    &db,
                    &[4, 1],
                    &[255, 4, 0, 32, 255, 255, 255, 253],
                    0,
                );
            }
        }
    });
    let mut stats = Stats::default();
    plan.handshake(&mut client).unwrap();
    let first = plan.poll(&mut client, &mut stats).unwrap().unwrap();
    assert_eq!(first["Q0"], 7);
    assert_eq!(first["high"], -3);
    assert_eq!(plan.poll(&mut client, &mut stats).unwrap(), None);
    let Err(Failure::Refused(message)) = plan.poll(&mut client, &mut stats) else {
        panic!("expected a refused read")
    };
    assert!(message.contains("read of DB65535.DBB65532-65535"));
    assert!(message.contains("PUT/GET is off"));
    assert_eq!(plan.poller.outputs()[1], 7.0);
    let next = plan.poll(&mut client, &mut stats).unwrap().unwrap();
    assert_eq!(next["Q0"], 19);
    assert_eq!(next["Q22"], 19);
    assert_eq!(
        (stats.requests[&4], stats.requests[&5], stats.exceptions),
        (8, 4, 1)
    );
    server.join().unwrap();
}

#[test]
fn names_rack_and_slot_when_connection_is_refused() {
    let (_, mut plan) = Plan::bind(&table()).unwrap();
    let (mut client, mut peer) = pair();
    peer.write_all(&[3, 0, 0, 11, 6, 0x80, 0, 1, 0, 0, 0])
        .unwrap();
    let message = plan.handshake(&mut client).unwrap_err().to_string();
    assert!(message.contains("rack 1, slot 2"));
}

#[test]
fn rejects_overlaps_bad_types_directions_and_out_of_range_locations() {
    for (index, key, value) in [
        (0, "bit", json!(8)),
        (0, "dir", json!("invalid")),
        (4, "dir", json!("toPlc")),
        (1, "size", json!("B")),
        (1, "byte", json!(0)),
        (2, "tag", json!("word")),
        (3, "db", json!(0)),
        (3, "byte", json!(65533)),
        (3, "db", json!(65536)),
    ] {
        let mut data = table();
        data["points"][index as usize][key] = value;
        assert!(Plan::bind(&data).is_none());
    }
    let mut data = table();
    data["rack"] = 8.into();
    assert!(Plan::bind(&data).is_none());
    data["rack"] = 0.into();
    data["slot"] = 32.into();
    assert!(Plan::bind(&data).is_none());
}

#[test]
fn sparse_latches_in_a_wide_map_keep_unreported_points_out_of_writes() {
    let mut points = Vec::with_capacity(20000);
    for i in 0..10000 {
        for (dir, area) in [("toPlc", "I"), ("fromPlc", "Q")] {
            points.push(json!({"tag":format!("{area}{i}"),"dir":dir,"area":area,"byte":4*i,"size":"D","type":"DINT"}));
        }
    }
    let data = json!({"protocol":"s7", "rack":0, "slot":1, "points":points});
    let (mut sensors, mut plan) = Plan::bind(&data).unwrap();
    sensors.latch(&json!({"I9999":"0xff","I20":"-9.5","I456":"invalid"}));
    sensors.latch(&json!({"I0":true,"I20":"2.5e1"}));
    plan.snapshot(&sensors);
    let (mut items, mut bytes) = (Vec::new(), Vec::new());
    plan.poller.write_items(&mut items, &mut bytes);
    assert_eq!(
        items.iter().map(|it| it.byte).collect::<Vec<_>>(),
        [0, 80, 1824, 39996]
    );
    assert_eq!(bytes, [0, 0, 0, 1, 0, 0, 0, 25, 0, 0, 0, 0, 0, 0, 0, 255]);
    assert_eq!(plan.off()["Q9999"], 0);
}
