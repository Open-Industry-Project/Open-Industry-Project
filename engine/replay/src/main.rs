//! Replay independent drive and guided physics images through the browser kernels.
use std::io::{self, BufRead, Error, ErrorKind, Read, Write};
use std::process::ExitCode;

const MAX_WORDS: usize = 128 * 1024 * 1024 / size_of::<u64>();

fn bytes(data: &mut [u64]) -> &mut [u8] {
    // SAFETY: u64 admits all byte patterns and has no padding. The exclusive
    // borrow ends before advance reads the words. OIP1 requires little endian.
    unsafe { std::slice::from_raw_parts_mut(data.as_mut_ptr().cast(), size_of_val(data)) }
}

fn record(
    input: &mut impl Read,
    output: &mut impl Write,
    data: &mut Vec<u64>,
    positions: &mut Vec<f32>,
) -> io::Result<()> {
    let mut header = [0u8; 40];
    input.read_exact(&mut header)?;
    let guided = match &header[..4] {
        b"OIP1" => false,
        b"OIG1" => true,
        _ => return Err(Error::new(ErrorKind::InvalidData, "unknown kernel record")),
    };
    let words = u32::from_le_bytes(header[4..8].try_into().unwrap()) as usize;
    if words > MAX_WORDS {
        return Err(Error::new(ErrorKind::InvalidData, "arena exceeds 128 MiB"));
    }
    let mut config = [0; 6];
    for (value, field) in config.iter_mut().zip(header[8..32].as_chunks::<4>().0) {
        *value = u32::from_le_bytes(*field);
    }
    let dt = f64::from_le_bytes(header[32..].try_into().unwrap());
    data.try_reserve_exact(words.saturating_sub(data.len()))
        .map_err(|_| Error::new(ErrorKind::OutOfMemory, "cannot allocate arena"))?;
    data.resize(words, 0);
    input.read_exact(bytes(data))?;
    positions.clear();
    if guided {
        let counts = config.map(|n| n as usize);
        if counts[3] > (MAX_WORDS - words) * 2 / 7 {
            return Err(Error::new(
                ErrorKind::InvalidData,
                "guided frame exceeds 128 MiB",
            ));
        }
        positions
            .try_reserve_exact(counts[3] * 7)
            .map_err(|_| Error::new(ErrorKind::OutOfMemory, "cannot allocate guided frame"))?;
        positions.resize(counts[3] * 7, 0.);
        // SAFETY: f64 and u64 have the same layout and allow all bit patterns.
        // The mutable view is released before writing the image to stdout.
        let rows =
            unsafe { std::slice::from_raw_parts_mut(data.as_mut_ptr().cast::<f64>(), data.len()) };
        oip_guided::advance(rows, counts, dt, positions).map_err(|id| {
            Error::new(
                ErrorKind::InvalidData,
                if id == 0 {
                    "invalid guided physics image".to_owned()
                } else if id > counts[3] {
                    format!("case {} outside guided lane", id - counts[3])
                } else {
                    format!("blocked guided feed at case {id}")
                },
            )
        })?;
    } else {
        let (motions, drives) = oip_kernel::advance(data, config, dt)
            .map_err(|reason| Error::new(ErrorKind::InvalidData, reason))?;
        header[24..28].copy_from_slice(&motions.to_le_bytes());
        header[28..32].copy_from_slice(&drives.to_le_bytes());
    }
    output.write_all(&header)?;
    output.write_all(bytes(data))?;
    for position in positions.iter() {
        output.write_all(&position.to_le_bytes())?;
    }
    // A client may wait for the result before supplying another image.
    output.flush()
}

fn replay(mut input: impl BufRead, mut output: impl Write) -> io::Result<()> {
    let mut data = Vec::new();
    let mut positions = Vec::new();
    let mut number = 0u64;
    while !input.fill_buf()?.is_empty() {
        number += 1;
        record(&mut input, &mut output, &mut data, &mut positions)
            .map_err(|e| Error::new(e.kind(), format!("record {number}: {e}")))?;
    }
    Ok(())
}

fn main() -> ExitCode {
    let output = io::BufWriter::new(io::stdout().lock());
    match replay(io::stdin().lock(), output) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("oip-replay: {error}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn packet(config: [u32; 6], dt: f64, data: &[u64]) -> Vec<u8> {
        let mut bytes = b"OIP1".to_vec();
        bytes.extend((data.len() as u32).to_le_bytes());
        bytes.extend(config.into_iter().flat_map(u32::to_le_bytes));
        bytes.extend(dt.to_le_bytes());
        bytes.extend(data.iter().flat_map(|v| v.to_le_bytes()));
        bytes
    }

    #[test]
    fn updates_both_queues_and_reuses_the_buffer_for_smaller_inputs() {
        let mut words = [0; 18];
        words[0] = 1f64.to_bits(); // command
        words[2] = 1f64.to_bits(); // stroke
        words[3] = 4f64.to_bits(); // speed
        words[7] = 1 << 40; // moving
        words[8] = 1; // dirty
        words[9] = 2f64.to_bits(); // authored speed
        words[10] = 2f64.to_bits(); // rated speed
        words[11] = 1f64.to_bits(); // acceleration time
        words[15] = 0xffff_fffe_ffff_fffe; // no setpoint or gate
        words[17] = 1; // active
        let mut input = packet([1; 6], 0.25, &words);
        input.extend(packet([0; 6], 0.5, &[u64::MAX]));
        words[1] = 1f64.to_bits();
        words[7] = 0x0101_0000_0000_0000; // command and latch
        words[14] = 0.5f64.to_bits();
        let mut expected = packet([1, 1, 1, 1, 0, 1], 0.25, &words);
        expected.extend(packet([0; 6], 0.5, &[0xffff_ffff_0000_0000]));
        let mut output = Vec::new();
        replay(&input[..], &mut output).unwrap();
        assert_eq!(output, expected);
    }

    #[test]
    fn rejects_bad_headers_and_kernel_inputs_before_writing() {
        let valid = packet([0; 6], 0.1, &[0]);
        let mut wrong_magic = valid.clone();
        wrong_magic[3] = b'2';
        let mut oversized = valid.clone();
        oversized[4..8].copy_from_slice(&(MAX_WORDS as u32 + 1).to_le_bytes());
        for input in [
            wrong_magic,
            oversized,
            packet([0; 6], f64::NAN, &[0]),
            packet([0; 6], 0.1, &[]),
            packet([0, 0, 0, 0, 0, 1], 0.1, &[0]),
        ] {
            let mut output = Vec::new();
            let error = replay(&input[..], &mut output).unwrap_err();
            assert_eq!(error.kind(), ErrorKind::InvalidData);
            assert!(output.is_empty());
        }
    }

    #[test]
    fn guided_images_can_share_a_stream_with_drive_batches() {
        let mut guided = packet([0, 0, 1, 0, 0, 0], 1. / 60., &[0; 2]);
        guided[..4].copy_from_slice(b"OIG1");
        let drive = packet([0; 6], 0.1, &[0]);
        let mut input = guided.clone();
        input.extend(&drive);
        let mut expected = input.clone();
        expected[40..48].copy_from_slice(&f64::INFINITY.to_le_bytes());
        let mut output = Vec::new();
        replay(&input[..], &mut output).unwrap();
        assert_eq!(output, expected);
        for (offset, value) in [(16, 2_u32), (20, u32::MAX), (24, 1), (28, 1)] {
            let mut bad = guided.clone();
            bad[offset..offset + 4].copy_from_slice(&value.to_le_bytes());
            let mut output = Vec::new();
            assert_eq!(
                replay(&bad[..], &mut output).unwrap_err().kind(),
                ErrorKind::InvalidData
            );
            assert!(output.is_empty());
        }
    }

    #[test]
    fn eof_is_valid_only_between_records() {
        let valid = packet([0; 6], 0.1, &[0]);
        for n in 1..valid.len() {
            let mut input = valid.clone();
            input.extend(&valid[..n]);
            let mut output = Vec::new();
            let error = replay(&input[..], &mut output).unwrap_err();
            assert_eq!(error.kind(), ErrorKind::UnexpectedEof);
            assert!(error.to_string().contains("record 2"));
            assert_eq!(output, valid);
        }
    }
}
