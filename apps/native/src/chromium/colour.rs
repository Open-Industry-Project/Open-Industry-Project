//! Window pixel reads (eyedropper samples and MCP captures).
#[cfg(windows)]
use std::{ffi::c_void, mem::size_of, ptr::null_mut};
#[cfg(windows)]
use windows::Win32::{
    Foundation::{HWND, RECT},
    Graphics::Gdi::{
        BI_RGB, BITMAPINFO, BITMAPINFOHEADER, CLR_INVALID, CreateCompatibleBitmap, CreateCompatibleDC,
        CreateDIBSection, DIB_RGB_COLORS, DeleteDC, DeleteObject, GetDC, GetPixel, ReleaseDC, SelectObject,
    },
    Storage::Xps::{PRINT_WINDOW_FLAGS, PW_CLIENTONLY, PrintWindow},
    UI::WindowsAndMessaging::{GetClientRect, IsIconic, PW_RENDERFULLCONTENT},
};

/// As `#rrggbb`. The point is in physical pixels of the client area.
#[cfg(windows)]
pub(super) fn at(hwnd: isize, x: i32, y: i32) -> Option<String> {
    let hwnd = HWND(hwnd as _);
    // SAFETY: the bitmap leaves the context before both go.
    let colour = unsafe {
        let window = GetDC(Some(hwnd));
        let dc = CreateCompatibleDC(Some(window));
        let picture = CreateCompatibleBitmap(window, x + 1, y + 1);
        let before = SelectObject(dc, picture.into());
        // The last flag copies what the GPU drew, the viewport included.
        let drawn = PrintWindow(hwnd, dc, PRINT_WINDOW_FLAGS(PW_CLIENTONLY.0 | PW_RENDERFULLCONTENT)).as_bool();
        let colour = if drawn { GetPixel(dc, x, y).0 } else { CLR_INVALID };
        SelectObject(dc, before);
        let _ = DeleteObject(picture.into());
        let _ = DeleteDC(dc);
        ReleaseDC(Some(hwnd), window);
        colour
    };
    let [red, green, blue, _] = colour.to_le_bytes();
    (colour != CLR_INVALID).then(|| format!("#{red:02x}{green:02x}{blue:02x}"))
}

/// Capture a physical-pixel rectangle of the composited window client area as PNG.
/// Includes both DirectComposition layers (DX12 viewport and CEF UI).
#[cfg(windows)]
pub(crate) fn capture_region(hwnd: isize, x: i32, y: i32, w: i32, h: i32, max_width: u32) -> Option<Vec<u8>> {
    if hwnd == 0 || w <= 0 || h <= 0 {
        return None;
    }
    let hwnd = HWND(hwnd as _);
    let mut client = RECT::default();
    // SAFETY: GetClientRect writes into `client` for the live window handle.
    if unsafe { IsIconic(hwnd).as_bool() || GetClientRect(hwnd, &mut client).is_err() } {
        return None;
    }
    let (cw, ch) = (client.right, client.bottom);
    if cw <= 0 || ch <= 0 {
        return None;
    }
    let x0 = x.clamp(0, cw);
    let y0 = y.clamp(0, ch);
    let x1 = x.saturating_add(w).clamp(x0, cw);
    let y1 = y.saturating_add(h).clamp(y0, ch);
    let (rw, rh) = ((x1 - x0) as usize, (y1 - y0) as usize);
    if rw == 0 || rh == 0 {
        return None;
    }
    let bmi = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: cw,
            // Negative height requests a top-down 32-bit BGRA DIB.
            biHeight: -ch,
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        },
        ..Default::default()
    };
    let mut rgb = Vec::with_capacity(rw * rh * 3);
    // SAFETY: DIB bitmap and memory DC are released before returning; `bits`
    // remains valid for cw * ch * 4 bytes while `dib` is alive.
    let drawn = unsafe {
        let window = GetDC(Some(hwnd));
        let dc = CreateCompatibleDC(Some(window));
        let mut bits: *mut c_void = null_mut();
        let dib = CreateDIBSection(Some(dc), &bmi, DIB_RGB_COLORS, &mut bits, None, 0);
        let ok = if let Ok(dib) = dib && !bits.is_null() {
            let before = SelectObject(dc, dib.into());
            let drawn = PrintWindow(hwnd, dc, PRINT_WINDOW_FLAGS(PW_CLIENTONLY.0 | PW_RENDERFULLCONTENT)).as_bool();
            if drawn {
                let stride = cw as usize * 4;
                let src = std::slice::from_raw_parts(bits.cast::<u8>(), stride * ch as usize);
                for row in y0 as usize..y1 as usize {
                    let line = &src[row * stride + x0 as usize * 4..row * stride + x1 as usize * 4];
                    for px in line.chunks_exact(4) {
                        rgb.extend_from_slice(&[px[2], px[1], px[0]]);
                    }
                }
            }
            SelectObject(dc, before);
            let _ = DeleteObject(dib.into());
            drawn
        } else {
            false
        };
        let _ = DeleteDC(dc);
        ReleaseDC(Some(hwnd), window);
        ok
    };
    if !drawn {
        return None;
    }
    let (pixels, out_w, out_h) = if max_width > 0 && rw > max_width as usize {
        let dw = max_width as usize;
        let dh = ((rh * dw) / rw).max(1);
        (downscale_rgb(&rgb, rw, rh, dw, dh), dw as u32, dh as u32)
    } else {
        (rgb, rw as u32, rh as u32)
    };
    encode_png(&pixels, out_w, out_h)
}

#[cfg(unix)]
pub(super) fn at(hwnd: isize, x: i32, y: i32) -> Option<String> {
    let (w, h, bgra) = super::overlay_unix::request_capture(hwnd)?;
    if x < 0 || y < 0 || x as u32 >= w || y as u32 >= h {
        return None;
    }
    let idx = (y as usize * w as usize + x as usize) * 4;
    let px = bgra.get(idx..idx + 4)?;
    Some(format!("#{:02x}{:02x}{:02x}", px[2], px[1], px[0]))
}

#[cfg(unix)]
pub(crate) fn capture_region(hwnd: isize, x: i32, y: i32, w: i32, h: i32, max_width: u32) -> Option<Vec<u8>> {
    if w <= 0 || h <= 0 {
        return None;
    }
    let (cw, ch, bgra) = super::overlay_unix::request_capture(hwnd)?;
    let (cw, ch) = (cw as i32, ch as i32);
    if cw <= 0 || ch <= 0 {
        return None;
    }
    let x0 = x.clamp(0, cw);
    let y0 = y.clamp(0, ch);
    let x1 = x.saturating_add(w).clamp(x0, cw);
    let y1 = y.saturating_add(h).clamp(y0, ch);
    let (rw, rh) = ((x1 - x0) as usize, (y1 - y0) as usize);
    if rw == 0 || rh == 0 {
        return None;
    }
    let stride = cw as usize * 4;
    let mut rgb = Vec::with_capacity(rw * rh * 3);
    for row in y0 as usize..y1 as usize {
        let line = &bgra[row * stride + x0 as usize * 4..row * stride + x1 as usize * 4];
        for px in line.chunks_exact(4) {
            rgb.extend_from_slice(&[px[2], px[1], px[0]]);
        }
    }
    let (pixels, out_w, out_h) = if max_width > 0 && rw > max_width as usize {
        let dw = max_width as usize;
        let dh = ((rh * dw) / rw).max(1);
        (downscale_rgb(&rgb, rw, rh, dw, dh), dw as u32, dh as u32)
    } else {
        (rgb, rw as u32, rh as u32)
    };
    encode_png(&pixels, out_w, out_h)
}

fn downscale_rgb(src: &[u8], sw: usize, sh: usize, dw: usize, dh: usize) -> Vec<u8> {
    let mut dst = Vec::with_capacity(dw * dh * 3);
    for dy in 0..dh {
        let fy = (dy as f64 + 0.5) * (sh as f64 / dh as f64) - 0.5;
        let y0 = (fy.floor().max(0.0) as usize).min(sh - 1);
        let y1 = (y0 + 1).min(sh - 1);
        let wy = (fy - y0 as f64).clamp(0.0, 1.0);
        for dx in 0..dw {
            let fx = (dx as f64 + 0.5) * (sw as f64 / dw as f64) - 0.5;
            let x0 = (fx.floor().max(0.0) as usize).min(sw - 1);
            let x1 = (x0 + 1).min(sw - 1);
            let wx = (fx - x0 as f64).clamp(0.0, 1.0);
            let i00 = (y0 * sw + x0) * 3;
            let i10 = (y0 * sw + x1) * 3;
            let i01 = (y1 * sw + x0) * 3;
            let i11 = (y1 * sw + x1) * 3;
            for c in 0..3 {
                let top = src[i00 + c] as f64 * (1.0 - wx) + src[i10 + c] as f64 * wx;
                let bot = src[i01 + c] as f64 * (1.0 - wx) + src[i11 + c] as f64 * wx;
                dst.push((top * (1.0 - wy) + bot * wy).round().clamp(0.0, 255.0) as u8);
            }
        }
    }
    dst
}

fn encode_png(rgb: &[u8], width: u32, height: u32) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    let mut encoder = png::Encoder::new(&mut out, width, height);
    encoder.set_color(png::ColorType::Rgb);
    encoder.set_depth(png::BitDepth::Eight);
    encoder.set_compression(png::Compression::Fast);
    let mut writer = encoder.write_header().ok()?;
    writer.write_image_data(rgb).ok()?;
    drop(writer);
    Some(out)
}
