//! One Wasm instance per process image. Only incomplete frames live in the
//! transport between calls, so connections never share a pending request.
use super::{
    Image, MAX_FRAME, MAX_PDU, MAX_READ_REGISTERS, MBAP, ReplyError, Request, decode_frame,
    encode_frame, exception_name,
};

#[panic_handler]
fn panic(_: &core::panic::PanicInfo<'_>) -> ! {
    core::arch::wasm32::unreachable()
}

const WINDOW: usize = 4096;

#[repr(C)]
struct Buffers {
    image: Image,
    input: [u8; WINDOW],
    reply: [u8; MAX_FRAME],
    words: [u16; MAX_READ_REGISTERS],
}

static mut BUFFERS: Buffers = Buffers {
    image: Image::new(),
    input: [0; WINDOW],
    reply: [0; MAX_FRAME],
    words: [0; MAX_READ_REGISTERS],
};

#[unsafe(no_mangle)]
pub extern "C" fn modbus_base() -> usize {
    (&raw mut BUFFERS) as usize
}

fn with_buffers(run: impl FnOnce(&mut Buffers) -> i32) -> i32 {
    let ptr = &raw mut BUFFERS;
    // SAFETY: one synchronous borrower. The module has no imports, threads
    // or allocator. The host accesses the arrays only between calls.
    run(unsafe { &mut *ptr })
}

/// A positive result packs consumed bytes, exception flag, function and
/// output bytes. Zero needs more data. Negative results encode a bad length.
#[unsafe(no_mangle)]
pub extern "C" fn modbus_exchange(offset: usize, len: usize, mode: u32) -> i32 {
    with_buffers(|buffers| exchange(buffers, offset, len, mode))
}

fn exchange(buffers: &mut Buffers, offset: usize, len: usize, mode: u32) -> i32 {
    let Some(request) = buffers.input.get(offset..offset.saturating_add(len)) else {
        return 0;
    };
    // The client returns the received PDU and its transaction number.
    if mode == 2 {
        let header = match decode_frame(request) {
            Err(length) => return -1 - i32::from(length),
            Ok(None) => return 0,
            Ok(Some(header)) => header,
        };
        let mut result = header.frame_len() << 18;
        if header.modbus {
            buffers.words[0] = header.transaction;
            buffers.reply[..header.pdu_len].copy_from_slice(&request[MBAP..header.frame_len()]);
            result |= header.pdu_len;
        }
        return result as i32;
    }
    let (consumed, written, start) = if mode == 1 {
        match buffers.image.frame(request, &mut buffers.reply) {
            Err(length) => return -1 - i32::from(length),
            Ok(None) => return 0,
            Ok(Some(frame)) => (frame.consumed, frame.written, MBAP),
        }
    } else {
        let out = buffers.reply.first_chunk_mut::<MAX_PDU>().unwrap();
        (0, buffers.image.pdu(request, out), 0)
    };
    let mut result = (consumed << 18) | written;
    if written != 0 {
        let function = request.get(start).copied().unwrap_or(0);
        result |= (function as usize) << 9;
        result |= ((buffers.reply[start] & 0x80) as usize) << 10;
    }
    result as i32
}

#[unsafe(no_mangle)]
pub extern "C" fn modbus_frame(tid: u16, unit: u8, len: usize) -> i32 {
    with_buffers(|b| {
        b.input
            .get(..len)
            .and_then(|pdu| encode_frame(tid, unit, pdu, &mut b.reply))
            .unwrap_or(0) as i32
    })
}

/// A negative reply length encodes a request, otherwise check the reply.
/// Successful reads leave decoded registers in words. On refusal the host
/// receives the exception code and its ASCII description.
#[unsafe(no_mangle)]
pub extern "C" fn modbus_request(write: u32, address: usize, count: usize, reply_len: i32) -> i32 {
    with_buffers(|b| {
        let Some(words) = b.words.get_mut(..count) else {
            return -1;
        };
        let request = if write != 0 {
            Request::write(address, words)
        } else {
            Request::read(address, words)
        };
        let Some(mut request) = request else {
            return -1;
        };
        if reply_len < 0 {
            return request.pdu(b.reply.first_chunk_mut().unwrap()) as i32;
        }
        let Some(reply) = b.input.get(..reply_len as usize) else {
            return -1;
        };
        match request.answer(reply) {
            Ok(()) => 0,
            Err(ReplyError::Acknowledgement) => -2,
            Err(ReplyError::Function(None)) => -3,
            Err(ReplyError::Function(Some(fc))) => 0x100 | i32::from(fc),
            Err(ReplyError::ByteCount(n)) => 0x200 | i32::from(n),
            Err(ReplyError::Refused(code)) => {
                let message = exception_name(code).as_bytes();
                b.reply[..message.len()].copy_from_slice(message);
                ((message.len() as i32) << 16) | 0x300 | i32::from(code)
            }
        }
    })
}
