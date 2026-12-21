//! Prepare packaged WebP tiles on the HTTP threads. The viewport consumes
//! each image once, in scene order, after the editor binds its atlas layers.
use std::{
    collections::HashMap,
    io::Cursor,
    sync::{Mutex, OnceLock},
};

const MAX_PENDING: usize = 48 * 1024 * 1024;

#[derive(Default)]
pub(crate) struct Images(Mutex<Pending>);

#[derive(Default)]
struct Pending {
    next: u32,
    /// The newest ticket at the last start of a page.
    old: u32,
    bytes: usize,
    ready: HashMap<u32, Vec<u8>>,
}

impl Images {
    pub fn prepare(
        &self,
        bytes: &[u8],
        size: u32,
        roughness: bool,
        tiles: &[[u8; 2]],
    ) -> Option<u32> {
        let bytes_per_tile = pixels(size).ok()? * 4;
        let count = tiles.len().max(1);
        if count > 64 || (!tiles.is_empty() && (size != 256 || roughness)) {
            return None;
        }
        let (width, rgb) = decode(bytes, size)?;
        let levels = |pixels, width| mips(pixels, width, size, roughness, bytes_per_tile);
        let layers = if tiles.is_empty() {
            vec![levels(rgb, width)]
        } else {
            // A wall may use only a few cells of the baked lighting sheet.
            // Isolate each tile before filtering to avoid bleeding across seams.
            let mut layers = Vec::with_capacity(count);
            for &[column, row] in tiles {
                let x = u32::from(column) * size;
                let y = u32::from(row) * size;
                if x + size > width || y + size > width {
                    return None;
                }
                let mut tile = Vec::with_capacity((size * size * 3) as usize);
                for line in y..y + size {
                    let start = ((line * width + x) * 3) as usize;
                    tile.extend_from_slice(&rgb[start..start + 3 * size as usize]);
                }
                layers.push(levels(tile, size));
            }
            layers
        };
        let mut pending = self.0.lock().unwrap();
        if pending.bytes + bytes_per_tile * count > MAX_PENDING {
            return None;
        }
        // Consecutive tickets follow the request order. Each layer has an
        // independent lifetime even when decoded from the same source.
        let first = pending.next.checked_add(1)?;
        pending.next = pending.next.checked_add(count as u32)?;
        for (i, rgba) in layers.into_iter().enumerate() {
            pending.bytes += rgba.len();
            pending.ready.insert(first + i as u32, rgba);
        }
        Some(first)
    }

    pub fn take(&self, id: u32) -> Option<Vec<u8>> {
        let mut pending = self.0.lock().unwrap();
        let bytes = pending.ready.remove(&id)?;
        pending.bytes -= bytes.len();
        Some(bytes)
    }

    /// A page that goes away while it loads leaves tickets behind. The new page can
    /// have asked for some already, so only those from before the last start go.
    pub fn page_started(&self) {
        let mut pending = self.0.lock().unwrap();
        let old = pending.old;
        pending.ready.retain(|id, _| *id > old);
        pending.bytes = pending.ready.values().map(Vec::len).sum();
        pending.old = pending.next;
    }
}

// The browser handles animated images, alpha, colour profiles, orientation
// and arbitrary resampling. The shipped opaque squares need only 2x reductions.
fn decode(bytes: &[u8], size: u32) -> Option<(u32, Vec<u8>)> {
    let mut reader = image_webp::WebPDecoder::new(Cursor::new(bytes)).ok()?;
    let (width, height) = reader.dimensions();
    if width != height
        || !width.is_power_of_two()
        || !(size..=2048).contains(&width)
        || reader.has_alpha()
        || reader.is_animated()
    {
        return None;
    }
    reader.set_memory_limit(24 * 1024 * 1024);
    if reader.icc_profile().ok()?.is_some() || reader.exif_metadata().ok()?.is_some() {
        return None;
    }
    let mut rgb = vec![0; reader.output_buffer_size()?];
    reader.read_image(&mut rgb).ok()?;
    Some((width, rgb))
}

fn mips(mut rgb: Vec<u8>, mut width: u32, size: u32, roughness: bool, bytes: usize) -> Vec<u8> {
    let mut out = Vec::with_capacity(bytes);
    loop {
        if width <= size {
            for &[r, g, b] in rgb.as_chunks::<3>().0 {
                out.extend(if roughness {
                    [255, g, 0, 255]
                } else {
                    [r, g, b, 255]
                });
            }
        }
        if width == 1 {
            return out;
        }
        halve(&mut rgb, width as usize);
        width /= 2;
    }
}

fn halve(rgb: &mut Vec<u8>, size: usize) {
    let stride = size * 3;
    let mut dest = 0;
    for y in (0..rgb.len()).step_by(2 * stride) {
        for x in (y..y + stride).step_by(6) {
            for c in x..x + 3 {
                let sum = rgb[c] as u16
                    + rgb[c + 3] as u16
                    + rgb[c + stride] as u16
                    + rgb[c + stride + 3] as u16;
                rgb[dest] = (sum / 4) as u8;
                dest += 1;
            }
        }
    }
    rgb.truncate(dest);
}

pub(super) fn level(bytes: &[u8], size: u32) -> Result<&[u8], String> {
    let len = pixels(size)? * 4;
    let start = bytes
        .len()
        .checked_sub(len)
        .ok_or("Missing native mip level")?;
    Ok(&bytes[start..])
}

fn pixels(size: u32) -> Result<usize, String> {
    if !matches!(size, 256 | 512) {
        return Err("Invalid native texture size".into());
    }
    // All levels from the square base down through 1 x 1.
    Ok(((size * size * 4 - 1) / 3) as usize)
}

pub(super) fn white(size: u32) -> Result<&'static [u8], String> {
    static SMALL: OnceLock<Vec<u8>> = OnceLock::new();
    static LARGE: OnceLock<Vec<u8>> = OnceLock::new();
    let n = pixels(size)?;
    let cache = if size == 256 { &SMALL } else { &LARGE };
    Ok(cache.get_or_init(|| vec![255; n * 4]))
}

pub(super) fn roughness(size: u32, samples: &[u8]) -> Result<Vec<u8>, String> {
    let n = pixels(size)?;
    if samples.len() != n * 2 {
        return Err("Invalid native roughness mip chain".into());
    }
    let mut rgba = vec![0; n * 4];
    for (out, pair) in rgba.chunks_exact_mut(4).zip(samples.chunks_exact(2)) {
        out.copy_from_slice(&[255, pair[0], 0, pair[1]]);
    }
    Ok(rgba)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prepared_images_serve_both_atlas_sizes_and_consume_one_ticket() {
        use image_webp::{ColorType, WebPEncoder};
        let images = Images::default();
        let mut encoded = vec![];
        let rgb: Vec<u8> = (0..512 * 512)
            .flat_map(|i| {
                [
                    if i % 2 == 0 { 72 } else { 216 },
                    if i / 512 % 2 == 0 { 25 } else { 51 },
                    50u8,
                ]
            })
            .collect();
        WebPEncoder::new(&mut encoded)
            .encode(&rgb, 512, 512, ColorType::Rgb8)
            .unwrap();
        let first = images.prepare(&encoded, 512, false, &[]).unwrap();
        let second = images.prepare(&encoded, 256, true, &[]).unwrap();
        let tile = images.take(second).unwrap();
        assert_eq!(tile, [255, 38, 0, 255].repeat(pixels(256).unwrap()));
        assert!(level(&tile, 512).is_err());
        assert!(images.take(second).is_none());
        images.page_started();
        let left = images.prepare(&encoded, 256, false, &[]).unwrap();
        let tile = images.take(first).unwrap();
        assert_eq!(&tile[..8], &[72, 25, 50, 255, 216, 25, 50, 255]);
        assert_eq!(
            level(&tile, 256).unwrap(),
            [144, 38, 50, 255].repeat(pixels(256).unwrap())
        );
        images.page_started();
        assert!(images.0.lock().unwrap().ready.contains_key(&left));
        images.page_started();
        assert_eq!(images.0.lock().unwrap().bytes, 0);
        assert!(images.prepare(&encoded, 128, false, &[]).is_none());
        assert!(images.prepare(&encoded[..8], 256, false, &[]).is_none());
        let mut transparent = vec![];
        WebPEncoder::new(&mut transparent)
            .encode(&vec![34; 256 * 256 * 4], 256, 256, ColorType::Rgba8)
            .unwrap();
        assert!(images.prepare(&transparent, 256, false, &[]).is_none());
    }

    #[test]
    fn wall_sheet_tiles_keep_their_edges_through_the_last_mip() {
        let pixels: Vec<_> = (0..512 * 512)
            .map(|i| ((i % 512) / 256 * 47 + i / (512 * 256) * 137) as u8)
            .collect();
        let mut sheet = vec![];
        image_webp::WebPEncoder::new(&mut sheet)
            .encode(&pixels, 512, 512, image_webp::ColorType::L8)
            .unwrap();
        let images = Images::default();
        let id = images
            .prepare(&sheet, 256, false, &[[1, 0], [0, 1], [1, 1]])
            .unwrap();
        for (i, c) in [47, 137, 184].into_iter().enumerate() {
            let tile = images.take(id + i as u32).unwrap();
            assert!(
                tile.as_chunks::<4>()
                    .0
                    .iter()
                    .all(|rgba| *rgba == [c, c, c, 255])
            );
        }
        assert!(
            images
                .prepare(&sheet, 256, false, &[[0, 0], [2, 0]])
                .is_none()
        );
        assert_eq!(images.0.lock().unwrap().bytes, 0);
    }

    #[test]
    fn matches_browser_orm_and_placeholder_bytes_through_the_last_mip() {
        for size in [256, 512] {
            let (mut pairs, mut expected) = (Vec::new(), Vec::new());
            let mut dim = size;
            while dim > 0 {
                for i in 0..dim * dim {
                    let (green, alpha) = ((i + dim) as u8, (i * 31 + dim * 2) as u8);
                    pairs.extend_from_slice(&[green, alpha]);
                    expected.extend_from_slice(&[255, green, 0, alpha]);
                }
                dim /= 2;
            }
            assert_eq!(roughness(size, &pairs).unwrap(), expected);
            assert_eq!(white(size).unwrap(), &vec![255; expected.len()]);
            assert!(roughness(size, &pairs[..pairs.len() - 1]).is_err());
        }
        assert!(white(u32::MAX).is_err());
        assert!(roughness(0, &[]).is_err());
    }
}
