//! Each drive publishes one packed inverse rotation. All tubes and axle
//! stubs using it read that texel, including on downlevel WebGL adapters.
use super::Renderer;
use std::f64::consts::TAU;

// A row contains 1,024 drives. Even the minimum 2D limit covers every
// instance that fits into the renderer's 128 MiB pose buffer.
const WIDTH: u32 = 1024;
pub const MAX: u32 = WIDTH * 2048;

// Match scene/surface.ts. A half-way mantissa rounds up, including when
// the lower binary16 value is even. Subnormals use the original double.
pub fn half(value: f64) -> u32 {
    let bits = (value as f32).to_bits();
    let sign = (bits >> 16) & 0x8000;
    let exponent = ((bits >> 23) & 255) as i32 - 127;
    let magnitude = if exponent < -14 {
        (value.abs() * 16_777_216.).round() as u32
    } else if exponent > 15 {
        0x7bff
    } else {
        let base = ((exponent + 15) as u32) << 10;
        (base + (((bits & 0x7fffff) + 4096) >> 13)).min(0x7bff)
    };
    sign | magnitude
}

pub fn rotation(angle: f64) -> u32 {
    let (sin, cos) = angle.sin_cos();
    half(cos - 1.) | (half(sin) << 16)
}

/// Each bank retains its editor angle and angular speed. Sample from that
/// anchor so skipped draws and restoring a previous sample cannot add drift.
#[derive(Default)]
pub struct RollerDrives {
    pub moving: bool,
    time: f64,
    banks: Vec<[f64; 2]>,
    words: Vec<u32>,
}

impl RollerDrives {
    pub fn bind(&mut self, data: &[[f64; 2]], sim_time: f64) -> Result<(), String> {
        if data.len() > MAX as usize
            || !sim_time.is_finite()
            || !data.iter().flatten().all(|v| v.is_finite())
        {
            return Err("Invalid roller drives".into());
        }
        self.time = sim_time;
        self.moving = data.iter().any(|row| row[1] != 0.);
        self.banks.clear();
        self.banks.extend_from_slice(data);
        self.words.resize(data.len(), 0);
        Ok(())
    }

    pub fn sample(&mut self, sim_time: f64) -> Result<&[u32], String> {
        let dt = sim_time - self.time;
        if !dt.is_finite() {
            return Err("Invalid roller time".into());
        }
        for (&[angle, speed], word) in self.banks.iter().zip(&mut self.words) {
            let phase = if dt > 0. && speed != 0. {
                (angle + speed * dt) % TAU
            } else {
                angle
            };
            if !phase.is_finite() {
                return Err("Invalid roller phase".into());
            }
            *word = rotation(phase);
        }
        Ok(&self.words)
    }

    pub fn apply(&mut self, renderer: &mut Renderer, sim_time: f64) -> Result<(), String> {
        renderer.rollers(self.sample(sim_time)?)
    }

    pub fn clear(&mut self) {
        *self = Self::default();
    }
}

pub(super) fn texture(device: &wgpu::Device, height: u32) -> wgpu::TextureView {
    device
        .create_texture(&wgpu::TextureDescriptor {
            label: Some("Roller rotations"),
            size: wgpu::Extent3d {
                width: WIDTH,
                height,
                depth_or_array_layers: 1,
            },
            format: wgpu::TextureFormat::R32Uint,
            dimension: wgpu::TextureDimension::D2,
            texture_binding_view_dimension: None,
            mip_level_count: 1,
            sample_count: 1,
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
            view_formats: &[],
        })
        .create_view(&Default::default())
}

impl Renderer {
    pub fn rollers(&mut self, words: &[u32]) -> Result<(), String> {
        if words.len() > MAX as usize || words.iter().any(|&w| !crate::scene::finite_pair(w)) {
            return Err("Invalid roller rotations".into());
        }
        if !words.is_empty() {
            self.invalidate_mirror();
        }
        let count = words.len() as u32;
        let height = count.div_ceil(WIDTH);
        if height > self.assets.rollers.texture().height() {
            self.assets.rollers = texture(&self.device, height.next_power_of_two());
            self.record_draws();
        }
        let upload = |y, width, height, data: &[u32]| {
            self.queue.write_texture(
                wgpu::TexelCopyTextureInfo {
                    texture: self.assets.rollers.texture(),
                    mip_level: 0,
                    origin: wgpu::Origin3d { x: 0, y, z: 0 },
                    aspect: wgpu::TextureAspect::All,
                },
                bytemuck::cast_slice(data),
                wgpu::TexelCopyBufferLayout {
                    bytes_per_row: Some(width * 4),
                    ..Default::default()
                },
                wgpu::Extent3d {
                    width,
                    height,
                    depth_or_array_layers: 1,
                },
            );
        };
        let rows = count / WIDTH;
        let (full, last) = words.split_at((rows * WIDTH) as usize);
        if !full.is_empty() {
            upload(0, WIDTH, rows, full);
        }
        if !last.is_empty() {
            upload(rows, last.len() as u32, 1, last);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn packed_rotations_match_editor_texels() {
        assert_eq!(rotation(0.), 0);
        assert_eq!(rotation(-0.), 0x8000_0000);
        assert_eq!(rotation(0.25), 0x33eb_a7f5);
        assert_eq!(rotation(-0.75), 0xb974_b44b);
        assert_eq!(rotation(1e-6), 0x0011_8000);
        assert_eq!(half(1. + 1. / 2048.), 0x3c01);
        assert_eq!(half(-1. / 33_554_432.), 0x8001);
    }

    #[test]
    fn skipped_and_restored_draws_use_the_original_phase() {
        let mut drives = RollerDrives::default();
        drives
            .bind(&[[0.25, 2.], [-0.25, -2.], [1., 0.]], 15.)
            .unwrap();
        let anchor = drives.sample(15.).unwrap().to_vec();
        let after = [0x3b61_bd8b, 0xbb61_bd8b, 0x3abb_b75b];
        assert_eq!(drives.sample(19.).unwrap(), after);
        assert_eq!(drives.sample(15.).unwrap(), anchor);
        drives.sample(15.333).unwrap();
        assert_eq!(drives.sample(19.).unwrap(), after);
        drives.bind(&[[0.25, -2.]], 19.).unwrap();
        assert_eq!(drives.sample(19.5).unwrap(), [0xb974_b44b]);
        drives.clear();
        assert!(drives.sample(20.).unwrap().is_empty());
    }

    #[test]
    fn invalid_drives_do_not_replace_the_last_valid_anchor() {
        let mut drives = RollerDrives::default();
        drives.bind(&[[1., 0.]], 5.).unwrap();
        assert!(drives.bind(&[[0., f64::NAN]], 5.).is_err());
        assert!(drives.bind(&[], f64::INFINITY).is_err());
        assert!(drives.sample(f64::NAN).is_err());
        assert_eq!(drives.sample(6.).unwrap(), [0x3abb_b75b]);
    }
}
