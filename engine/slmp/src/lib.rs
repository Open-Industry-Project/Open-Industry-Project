//! A device table binds once to dense I/O slots, in declaration order per direction.
//! A cycle writes supplied slots first, then gathers all reads into staging storage.

mod wire;
pub use wire::*;

#[cfg(test)]
mod tests;
#[cfg(target_arch = "wasm32")]
mod wasm;

#[derive(Debug, Clone, Copy)]
pub struct Point {
    pub device: u8,
    pub number: u32,
    pub bits: bool,
    pub words: usize,
    pub write: bool,
}

#[derive(Clone, Copy)]
struct Cell {
    rank: u8,
    number: u32,
    write: bool,
    slot: usize,
}

#[derive(Default)]
pub struct Plan {
    cells: Vec<Cell>,
    pub write_words: usize,
    pub read_words: usize,
}

pub struct Batch {
    pub item: Item,
    pub write: bool,
    cells: std::ops::Range<usize>,
}

impl Plan {
    pub fn bind(points: &[Point]) -> Result<Self, Error> {
        let mut write_words = 0;
        let mut read_words = 0;
        let mut cells = Vec::with_capacity(points.len());
        for &Point {
            device,
            number,
            bits,
            words,
            write,
        } in points
        {
            if words != 1 && (bits || words != 2) {
                return Err(Error::Count);
            }
            let rank = Item {
                device,
                number,
                bits,
                points: words,
            }
            .validate()?;
            let next = if write {
                &mut write_words
            } else {
                &mut read_words
            };
            for offset in 0..words {
                cells.push(Cell {
                    rank,
                    number: number + offset as u32,
                    write,
                    slot: *next,
                });
                *next += 1;
            }
        }
        cells.sort_unstable_by_key(|c| (c.rank, c.number));
        if cells
            .windows(2)
            .any(|w| w[0].rank == w[1].rank && w[0].number == w[1].number)
        {
            return Err(Error::Overlap);
        }
        // Preserve address order on each side without sorting the same cells again.
        if read_words > 0 && write_words > 0 {
            let mut reads = Vec::with_capacity(read_words);
            reads.extend(cells.extract_if(.., |c| !c.write));
            cells.extend(reads);
        }
        Ok(Self {
            cells,
            write_words,
            read_words,
        })
    }

    /// Start each cycle at cursor zero with a snapshot of the supplied flags.
    pub fn next(&self, cursor: &mut usize, supplied: &[bool]) -> Option<Batch> {
        let available = |c: &Cell| !c.write || supplied[c.slot];
        let start = loop {
            let c = self.cells.get(*cursor)?;
            if available(c) {
                break c;
            }
            *cursor += 1;
        };
        let (device, bits) = DEVICES[start.rank as usize];
        let first = *cursor;
        *cursor += 1;
        let mut last = start.number;
        // Reads can span sixteen unused addresses. Every written address must have a value.
        let step = if start.write { 1 } else { 17 };
        while let Some(c) = self.cells.get(*cursor) {
            if c.write != start.write
                || c.rank != start.rank
                || c.number - last > step
                || c.number - start.number >= limit(bits) as u32
                || !available(c)
            {
                break;
            }
            last = c.number;
            *cursor += 1;
        }
        Some(Batch {
            item: Item {
                device,
                bits,
                number: start.number,
                points: (last - start.number + 1) as usize,
            },
            write: start.write,
            cells: first..*cursor,
        })
    }

    pub fn request(&self, batch: &Batch, words: &[u16], dst: &mut [u8; MAX_REQUEST]) -> usize {
        let size = batch.item.header(batch.write, dst);
        if batch.write {
            let data = &mut dst[REQUEST..size];
            for (i, cell) in self.cells[batch.cells.clone()].iter().enumerate() {
                let word = words[cell.slot];
                if batch.item.bits {
                    put_bit(data, i, word != 0);
                } else {
                    data[2 * i..2 * i + 2].copy_from_slice(&word.to_le_bytes());
                }
            }
        }
        size
    }

    /// Publish staging storage only after all batches have succeeded.
    pub fn accept(&self, batch: &Batch, frame: &[u8], staging: &mut [u16]) -> Result<(), Error> {
        let (code, data) = response(frame)?;
        if code != 0 {
            return Err(Error::Refused(code));
        }
        if batch.write {
            return if data.is_empty() {
                Ok(())
            } else {
                Err(Error::Length)
            };
        }
        let item = batch.item;
        item.check(data)?;
        for cell in &self.cells[batch.cells.clone()] {
            let at = (cell.number - item.number) as usize;
            staging[cell.slot] = if item.bits {
                u16::from(bit(data, at))
            } else {
                u16::from_le_bytes([data[2 * at], data[2 * at + 1]])
            };
        }
        Ok(())
    }
}
