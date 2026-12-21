use super::*;

fn check(image: &mut Image, request: &[u8], expected: &[u8]) {
    let mut reply = [0xff; MAX_PDU];
    let len = image.pdu(request, &mut reply);
    assert_eq!(&reply[..len], expected);
}

#[test]
fn last_address_and_wire_order() {
    let mut image = Image::new();
    image.discrete_inputs[65535] = 1;
    image.input_registers[65535] = 0x1234;
    check(&mut image, &[2, 255, 247, 0, 9], &[2, 2, 0, 1]);
    check(&mut image, &[4, 255, 255, 0, 1], &[4, 2, 0x12, 0x34]);
    for write in [[5, 255, 255, 255, 0], [6, 255, 255, 0xbc, 0xde]] {
        check(&mut image, &write, &write);
    }
    check(&mut image, &[1, 255, 255, 0, 1], &[1, 1, 1]);
    check(&mut image, &[3, 255, 255, 0, 1], &[3, 2, 0xbc, 0xde]);
    for fc in 1..=4 {
        check(&mut image, &[fc, 255, 255, 0, 2], &[fc | 128, 2]);
        check(&mut image, &[fc, 0, 0, 0, 0], &[fc | 128, 3]);
    }
    check(&mut image, &[5, 255, 255, 0, 0], &[5, 255, 255, 0, 0]);
    assert_eq!(image.coils[65535], 0);
    assert_eq!(image.discrete_inputs[65535], 1);
    assert_eq!(image.input_registers[65535], 0x1234);
}

#[test]
fn only_an_effective_output_write_advances_the_revision() {
    let mut image = Image::new();
    let writes: [&[u8]; 4] = [
        &[5, 0, 0, 255, 0],
        &[6, 0, 0, 1, 0],
        &[15, 0, 0, 0, 9, 2, 0x06, 1],
        &[16, 0, 0, 0, 3, 6, 1, 0, 2, 0, 3, 0],
    ];
    for (i, write) in writes.into_iter().enumerate() {
        check(&mut image, write, &write[..5]);
        check(&mut image, write, &write[..5]);
        check(&mut image, &[5, 0, 0, 0, 1], &[0x85, ILLEGAL_DATA_VALUE]);
        check(&mut image, &[2, 0, 0, 0, 1], &[2, 1, 0]);
        assert_eq!(image.revision(), (i + 1) as u32);
    }
    assert_eq!(&image.coils[..9], &[0, 1, 1, 0, 0, 0, 0, 0, 1]);
    assert_eq!(&image.holding_registers[..3], &[256, 512, 768]);
    image.revision = u32::MAX;
    check(&mut image, writes[0], writes[0]);
    assert_eq!(image.revision(), 0);
}

#[test]
fn largest_blocks_end_exactly_at_the_image_boundary() {
    let mut image = Image::new();
    let mut request = [0; 252];
    for (k, byte) in request[6..].iter_mut().enumerate() {
        *byte = k as u8;
    }
    for (fc, count, max_read) in [(15, 1968u16, 2000u16), (16, 123, 125)] {
        let [a, b] = 0u16.wrapping_sub(count).to_be_bytes();
        let [c, d] = count.to_be_bytes();
        request[..6].copy_from_slice(&[fc, a, b, c, d, 246]);
        check(&mut image, &request, &request[..5]);
        let read = if fc == 15 { 1 } else { 3 };
        let [a, b] = 0u16.wrapping_sub(max_read).to_be_bytes();
        let [c, d] = max_read.to_be_bytes();
        let mut expected = [0; 252];
        expected[..2].copy_from_slice(&[read, 250]);
        expected[6..].copy_from_slice(&request[6..]);
        check(&mut image, &[read, a, b, c, d], &expected);
        check(&mut image, &[read, 0, 0, c, d + 1], &[read | 128, 3]);
    }
}

#[test]
fn rejects_malformed_writes_before_changing_any_cell() {
    let mut image = Image::new();
    image.coils.fill(1);
    image.holding_registers.fill(0xbed0);
    for request in [
        &[5, 255, 255, 0, 0][..],
        &[6, 255, 255, 0, 0],
        &[15, 255, 247, 0, 9, 2, 0, 0],
        &[16, 255, 254, 0, 2, 4, 0, 0, 0, 0],
    ] {
        let code = request[0] | 128;
        for n in 1..request.len() {
            check(&mut image, &request[..n], &[code, 3]);
        }
        let mut extra = request.to_vec();
        extra.push(0);
        check(&mut image, &extra, &[code, 3]);
    }
    check(&mut image, &[], &[128, 1]);
    check(&mut image, &[0xfe, 1], &[0xfe, 1]);
    check(&mut image, &[5, 255, 255, 0, 1], &[0x85, 3]);
    check(&mut image, &[15, 255, 255, 0, 2, 1, 0], &[0x8f, 2]);
    check(&mut image, &[16, 255, 255, 0, 2, 4, 0, 1, 0, 2], &[0x90, 2]);
    check(&mut image, &[16; 4096], &[0x90, 3]);
    assert!(image.coils.iter().all(|&n| n == 1));
    assert!(image.holding_registers.iter().all(|&n| n == 0xbed0));
}

#[test]
fn tcp_headers_are_decoded_only_with_a_complete_request() {
    let mut image = Image::new();
    let mut reply = [0xff; MAX_FRAME];
    let write = [0, 9, 0, 0, 0, 6, 2, 6, 255, 255, 0x34, 0x56];
    for n in 0..write.len() {
        assert_eq!(image.frame(&write[..n], &mut reply), Ok(None));
        assert_eq!(image.holding_registers[65535], 0);
    }
    let mut other = write;
    other[3] = 1;
    let ignored = image.frame(&other, &mut reply).unwrap().unwrap();
    assert_eq!((ignored.consumed, ignored.written), (12, 0));
    assert_eq!(image.holding_registers[65535], 0);
    let read = [0x12, 0x34, 0, 0, 0, 6, 255, 3, 255, 255, 0, 1];
    let both = [write, read].concat();
    let first = image.frame(&both, &mut reply).unwrap().unwrap();
    assert_eq!(&reply[..first.written], &write);
    let next = image
        .frame(&both[first.consumed..], &mut reply)
        .unwrap()
        .unwrap();
    assert_eq!(
        &reply[..next.written],
        &[0x12, 0x34, 0, 0, 0, 5, 255, 3, 2, 0x34, 0x56]
    );
    for size in [0u16, 1, 255, 65535] {
        let [a, b] = size.to_be_bytes();
        assert_eq!(image.frame(&[1, 0, 0, 0, a, b, 0], &mut reply), Err(size));
    }
    let mut maximum = [0; MAX_FRAME];
    maximum[5] = 254;
    maximum[7] = 16;
    assert_eq!(image.frame(&maximum[..259], &mut reply), Ok(None));
    let frame = image.frame(&maximum, &mut reply).unwrap().unwrap();
    assert_eq!((frame.consumed, frame.written), (260, 9));
    assert_eq!(&reply[7..9], &[0x90, 3]);
}

#[test]
fn client_rejects_invalid_blocks_before_encoding() {
    assert!(Request::read(0, &mut []).is_none());
    assert!(Request::write(0, &[]).is_none());
    assert!(Request::read(0, &mut [0; MAX_READ_REGISTERS + 1]).is_none());
    assert!(Request::write(0, &[0; MAX_WRITE_REGISTERS + 1]).is_none());
    assert!(Request::read(65535, &mut [0; 2]).is_none());
    assert!(Request::write(65535, &[0; 2]).is_none());
    assert!(Request::read(usize::MAX, &mut [0]).is_none());
    let mut frame = [0; MAX_FRAME];
    assert_eq!(encode_frame(4, 1, &[], &mut frame), None);
    assert_eq!(encode_frame(4, 1, &[0; MAX_PDU + 1], &mut frame), None);
}

#[test]
fn reply_must_match_the_entire_request() {
    let mut write = Request::write(65535, &[0xabcd]).unwrap();
    let mut frame = [0xff; MAX_FRAME];
    let len = write.frame(65535, 7, &mut frame);
    assert_eq!(
        &frame[..len],
        &[255, 255, 0, 0, 0, 9, 7, 16, 255, 255, 0, 1, 2, 0xab, 0xcd]
    );
    let ack = &frame[7..12];
    for n in 0..ack.len() {
        assert!(write.answer(&ack[..n]).is_err());
    }
    assert_eq!(
        write.answer(&[16, 255, 254, 0, 1]),
        Err(ReplyError::Acknowledgement)
    );
    assert_eq!(
        write.answer(&[16, 255, 255, 0, 2]),
        Err(ReplyError::Acknowledgement)
    );
    assert_eq!(write.answer(&[0x90, 2]), Err(ReplyError::Refused(2)));
    assert_eq!(write.answer(ack), Ok(()));
    let mut words = [0xdead, 0xbeef];
    let good = [4, 4, 0xab, 0xcd, 0xfe, 0x12];
    for n in 0..good.len() {
        let mut request = Request::read(65534, &mut words).unwrap();
        assert!(request.answer(&good[..n]).is_err());
        assert_eq!(words, [0xdead, 0xbeef]);
    }
    let mut read = Request::read(65534, &mut words).unwrap();
    assert_eq!(read.answer(&[0x84]), Err(ReplyError::Refused(0)));
    assert_eq!(
        read.answer(&[3, 4, 0, 1, 0, 2]),
        Err(ReplyError::Function(Some(3)))
    );
    assert_eq!(
        read.answer(&[4, 2, 0, 1, 0, 2]),
        Err(ReplyError::ByteCount(2))
    );
    assert_eq!(read.answer(&good), Ok(()));
    assert_eq!(words, [0xabcd, 0xfe12]);
}

#[test]
fn client_and_server_exchange_maximum_blocks() {
    let mut image = Image::new();
    let mut frame = [0; MAX_FRAME];
    let mut response = [0; MAX_FRAME];
    let values = [0xbeef; MAX_WRITE_REGISTERS];
    let mut outputs = [0; MAX_READ_REGISTERS];
    image.input_registers[SPACE - MAX_READ_REGISTERS..].fill(0xba5e);
    for (tid, mut request) in [
        (
            65535,
            Request::write(SPACE - values.len(), &values).unwrap(),
        ),
        (
            0,
            Request::read(SPACE - outputs.len(), &mut outputs).unwrap(),
        ),
    ] {
        let len = request.frame(tid, 7, &mut frame);
        for end in 0..len {
            assert!(decode_frame(&frame[..end]).unwrap().is_none());
        }
        let reply = image.frame(&frame[..len], &mut response).unwrap().unwrap();
        let header = Header::decode(response.first_chunk().unwrap()).unwrap();
        assert_eq!(header.transaction, tid);
        assert_eq!(header.unit, 7);
        assert_eq!(header.frame_len(), reply.written);
        request.answer(&response[MBAP..reply.written]).unwrap();
    }
    assert_eq!(&image.holding_registers[SPACE - values.len()..], &values);
    assert_eq!(outputs, [0xba5e; MAX_READ_REGISTERS]);
}
