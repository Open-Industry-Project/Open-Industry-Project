//! Commands from the editor's native scene port. Arrays start with a byte
//! count and end on a four-byte boundary, including the double precision poses.
use bytemuck::Pod;
use oip_renderer::Renderer;
use std::borrow::Cow;

pub(super) struct Batch<'a>(pub &'a [u8]);

impl<'a> Batch<'a> {
    /// If this batch only updates display state and re-arms live follow, return
    /// its `(id, bodies)` so the renderer can keep live interpolation running.
    pub fn display_only_follow(&self) -> Option<(u32, u32)> {
        let mut batch = Batch(self.0);
        let mut follow = None;
        let mut draws = 0u32;
        while !batch.0.is_empty() {
            match batch.word().ok()? {
                9 | 13 | 14 => {
                    batch.bytes().ok()?;
                }
                10 | 11 => {
                    batch.word().ok()?;
                    batch.word().ok()?;
                }
                22 => {
                    batch.pairs::<4>().ok()?;
                    batch.flag().ok()?;
                }
                23 => {
                    batch.bytes().ok()?;
                    batch.flag().ok()?;
                    draws += 1;
                }
                30 | 34 => {
                    follow = Some((batch.word().ok()?, batch.word().ok()?));
                }
                48 => {
                    batch.word().ok()?;
                    batch.bytes().ok()?;
                }
                51 => {
                    batch.bytes().ok()?;
                }
                49 => {
                    for _ in 0..6 {
                        batch.word().ok()?;
                    }
                    batch.bytes().ok()?;
                }
                _ => return None,
            }
        }
        (draws == 1).then_some(follow).flatten()
    }

    fn take(&mut self, len: usize) -> Result<&'a [u8], String> {
        self.0
            .split_off(..len)
            .ok_or_else(|| "Truncated viewport command".into())
    }

    pub fn word(&mut self) -> Result<u32, String> {
        Ok(bytemuck::pod_read_unaligned(self.take(4)?))
    }

    pub fn flag(&mut self) -> Result<bool, String> {
        match self.word()? {
            0 => Ok(false),
            1 => Ok(true),
            _ => Err("Expected a viewport flag".into()),
        }
    }

    pub fn pairs<const N: usize>(&mut self) -> Result<[[u32; 2]; N], String> {
        let mut pairs = [[0; 2]; N];
        for word in pairs.as_flattened_mut() {
            *word = self.word()?;
        }
        Ok(pairs)
    }

    pub fn float(&mut self) -> Result<f32, String> {
        Ok(f32::from_bits(self.word()?))
    }

    pub fn bytes(&mut self) -> Result<&'a [u8], String> {
        let len = self.word()? as usize;
        Ok(&self.take(len.next_multiple_of(4))?[..len])
    }

    pub fn fixed<T: Pod>(&mut self) -> Result<T, String> {
        bytemuck::try_pod_read_unaligned(self.bytes()?)
            .map_err(|_| "Invalid viewport argument".into())
    }

    pub fn column<T: Pod>(&mut self) -> Result<Cow<'a, [T]>, String> {
        let raw = self.bytes()?;
        if !raw.len().is_multiple_of(size_of::<T>()) {
            return Err("Invalid viewport column length".into());
        }
        if let Ok(slice) = bytemuck::try_cast_slice(raw) {
            return Ok(Cow::Borrowed(slice));
        }
        // A double may begin four bytes into a word pair.
        Ok(Cow::Owned(
            raw.chunks_exact(size_of::<T>())
                .map(bytemuck::pod_read_unaligned)
                .collect(),
        ))
    }

    // Offsets address attachments in binding order, independent of GPU row ids.
    fn attachments(&mut self, count: usize) -> Result<Vec<f64>, String> {
        if count > crate::host::MAX_BATCH / size_of::<[f64; 16]>() {
            return Err("Oversized attachment binding".into());
        }
        let scales = self.column::<[f64; 3]>()?;
        let offsets = self.column::<[f64; 4]>()?;
        if scales.len() != count || offsets.len() > count {
            return Err("Invalid attachment count".into());
        }
        let mut local = vec![0.; 16 * count];
        for (matrix, &[x, y, z]) in local.as_chunks_mut::<16>().0.iter_mut().zip(scales.iter()) {
            matrix[0] = x;
            matrix[5] = y;
            matrix[10] = z;
            matrix[15] = 1.;
        }
        let mut next = 0;
        for &[index, x, y, z] in offsets.iter() {
            let i = index as usize;
            if i as f64 != index || i < next || i >= count {
                return Err("Invalid attachment index".into());
            }
            local[16 * i + 12..16 * i + 15].copy_from_slice(&[x, y, z]);
            next = i + 1;
        }
        // The shared renderer checks finite matrix elements, slot ids and body ends.
        Ok(local)
    }

    pub fn shared(
        &mut self,
        renderer: &mut Renderer,
        data: &crate::ring::Data,
    ) -> Result<(), String> {
        let id = self.word()?;
        let rows = self.column::<u32>()?;
        let positions = self.word()? as usize;
        let rotations = self.word()? as usize;
        let n = if rows.is_empty() {
            data.len as usize
        } else {
            rows.len()
        };
        if id != data.id
            || n > crate::ring::ROWS
            || positions != n * 3
            || (rotations != 0 && rotations != n * 4)
        {
            return Err("Invalid motion columns".into());
        }
        if rows.is_empty() {
            return renderer.body_poses(
                &[],
                oip_motion::Columns {
                    positions: data.positions[..positions].as_chunks::<3>().0,
                    rotations: data.rotations[..rotations].as_chunks::<4>().0,
                },
            );
        }
        let mut xyz = Vec::with_capacity(positions);
        let mut quat = Vec::with_capacity(rotations);
        for &row in rows.iter() {
            let i = row as usize;
            if row >= data.len || i >= crate::ring::ROWS {
                return Err("Invalid motion row".into());
            }
            xyz.extend_from_slice(&data.positions[3 * i..3 * i + 3]);
            if rotations > 0 {
                quat.extend_from_slice(&data.rotations[4 * i..4 * i + 4]);
            }
        }
        renderer.body_poses(
            &rows,
            oip_motion::Columns {
                positions: xyz.as_chunks::<3>().0,
                rotations: quat.as_chunks::<4>().0,
            },
        )
    }

    fn ray(
        &mut self,
        renderer: &mut Renderer,
        grouped: bool,
        result: &mut Vec<u8>,
    ) -> Result<(), String> {
        let eye = [self.float()?, self.float()?, self.float()?];
        let dir = [self.float()?, self.float()?, self.float()?];
        let far = self.float()?;
        if !self.0.is_empty() || !eye.iter().chain(&dir).all(|v| v.is_finite()) || far.is_nan() {
            return Err("Invalid viewport ray".into());
        }
        let hits = renderer.ray_to(eye, dir, far);
        if grouped {
            result.extend_from_slice(&(hits.len() as u32).to_le_bytes());
        }
        result.reserve(hits.len() * 20);
        for hit in hits {
            let [x, y, z] = hit.normal;
            result.extend_from_slice(bytemuck::bytes_of(&[hit.row as f32, hit.distance, x, y, z]));
        }
        Ok(())
    }

    fn ray_bytes(&mut self, op: u32) -> Result<&'a [u8], String> {
        match op {
            24 if self.0.len() == 28 => Ok(self.0),
            37 => {
                let rays = self.bytes()?;
                if !self.0.is_empty()
                    || !(28..=64 * 28).contains(&rays.len())
                    || rays.len() % 28 != 0
                {
                    return Err("Invalid viewport ray group".into());
                }
                Ok(rays)
            }
            _ => Err("Invalid viewport query".into()),
        }
    }

    pub fn rays(&mut self, op: u32, renderer: &mut Renderer) -> Result<Vec<u8>, String> {
        let mut result = Vec::new();
        for ray in self.ray_bytes(op)?.chunks_exact(28) {
            Batch(ray).ray(renderer, op == 37, &mut result)?;
        }
        Ok(result)
    }

    pub fn edit(&mut self, op: u32, r: &mut Renderer) -> Result<(), String> {
        match op {
            2 => r.geometry_bytes(self.bytes()?, self.flag()?, &self.column()?)?,
            3 => r.grow(&self.column()?)?,
            4 => r.update(&self.column()?, &self.column()?)?,
            5 => r.materials(&self.column()?, &self.column()?)?,
            6 => r.texture_layer(self.word()?, self.word()?, self.bytes()?)?,
            42 => {
                let size = self.word()?;
                r.texture_layer(size, self.word()?, super::textures::white(size)?)?;
            }
            43 => {
                let (size, layer) = (self.word()?, self.word()?);
                let rgba = super::textures::roughness(size, self.bytes()?)?;
                r.texture_layer(size, layer, &rgba)?;
            }
            7 => {
                r.refine(self.word()?, self.word()?, self.bytes()?)?;
            }
            9 => r.sunlight(self.fixed()?)?,
            10 => r.set_environment(self.float()?, self.word()?),
            11 => r.set_grid(self.float()?, self.float()?),
            14 => r.highlight(&self.column()?)?,
            15 => r.shells(&self.column()?, &self.column()?)?,
            16 => r.deform(self.word()?, &self.column()?, self.fixed()?)?,
            17 => r.rollers(&self.column()?)?,
            18 => r.fabric(&self.column()?, &self.column()?)?,
            19 => r.bind_motion(
                self.flag()?,
                &self.column()?,
                &self.column()?,
                &self.column()?,
            )?,
            20 => r.link_poses(&self.column()?, &self.column()?, &self.column()?)?,
            21 => r.body_poses(
                &self.column()?,
                oip_motion::Columns {
                    positions: &self.column()?,
                    rotations: &self.column()?,
                },
            )?,
            36 => {
                let ends = self.column::<u32>()?;
                let slots = self.column::<u32>()?;
                let local = self.attachments(slots.len())?;
                r.bind_motion(false, &ends, &slots, &local)?;
            }
            _ => return Err(format!("Unknown native viewport command {op}")),
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn attachment_bytes(scales: &[f64], offsets: &[f64]) -> Vec<u8> {
        let mut bytes = Vec::new();
        for column in [scales, offsets] {
            bytes.extend_from_slice(&(size_of_val(column) as u32).to_le_bytes());
            bytes.extend_from_slice(bytemuck::cast_slice(column));
        }
        bytes
    }

    #[test]
    fn sparse_offsets_reconstruct_column_major_matrices() {
        let mut bytes = attachment_bytes(&[1., 2., 3., -4., 5., 6.], &[1., 0., 1.001, -0.25]);
        bytes.extend_from_slice(&23_u32.to_le_bytes());
        let mut batch = Batch(&bytes);
        let local = batch.attachments(2).unwrap();
        assert_eq!(
            &local[..16],
            &[
                1., 0., 0., 0., 0., 2., 0., 0., 0., 0., 3., 0., 0., 0., 0., 1.
            ]
        );
        assert_eq!(
            &local[16..],
            &[
                -4., 0., 0., 0., 0., 5., 0., 0., 0., 0., 6., 0., 0., 1.001, -0.25, 1.
            ]
        );
        assert_eq!(batch.word().unwrap(), 23);
    }

    #[test]
    fn rejects_malformed_attachment_columns_and_indices() {
        let scales = [1.; 6];
        assert!(
            Batch(&attachment_bytes(&scales, &[]))
                .attachments(3)
                .is_err()
        );
        assert!(
            Batch(&attachment_bytes(&scales, &[1.; 3]))
                .attachments(2)
                .is_err()
        );
        for i in [-1., 0.25, 2., f64::NAN, f64::INFINITY] {
            let bytes = attachment_bytes(&scales, &[i, 1., 2., 3.]);
            assert!(Batch(&bytes).attachments(2).is_err());
        }
        for i in [0., 1.] {
            let bytes = attachment_bytes(&scales, &[1., 1., 2., 3., i, 4., 5., 6.]);
            assert!(Batch(&bytes).attachments(2).is_err());
        }
    }

    #[test]
    fn mixed_precision_columns_keep_the_following_command_aligned() {
        let words = [8_u64, 0, 0, 0];
        let mut bytes = bytemuck::bytes_of(&words).to_vec();
        bytes[4..12].copy_from_slice(&42.5f64.to_le_bytes());
        bytes[12..16].copy_from_slice(&3u32.to_le_bytes());
        bytes[16..19].copy_from_slice(b"abc");
        bytes[20..24].copy_from_slice(&24u32.to_le_bytes());
        let mut batch = Batch(&bytes[..24]);
        assert_eq!(batch.column::<f64>().unwrap().as_ref(), &[42.5]);
        assert_eq!(batch.bytes().unwrap(), b"abc");
        assert_eq!(batch.word().unwrap(), 24);
        assert!(batch.0.is_empty());
    }

    #[test]
    fn only_accepts_complete_bounded_queries_on_the_read_port() {
        let bytes = [0; 28];
        assert!(Batch(&bytes).ray_bytes(24).is_ok());
        assert!(Batch(&bytes).ray_bytes(23).is_err());
        assert!(Batch(&bytes[..24]).ray_bytes(24).is_err());
        assert!(Batch(&[0; 32]).ray_bytes(24).is_err());
        for n in [0, 1, 27, 28, 29, 56, 64 * 28, 65 * 28] {
            let mut group = (n as u32).to_le_bytes().to_vec();
            group.resize(n + 4, 0);
            assert_eq!(
                Batch(&group).ray_bytes(37).is_ok(),
                n > 0 && n <= 64 * 28 && n % 28 == 0
            );
            group.extend_from_slice(&24u32.to_le_bytes());
            assert!(Batch(&group).ray_bytes(37).is_err());
        }
    }

    #[test]
    fn rejects_partial_or_mistyped_fields() {
        assert!(Batch(&[0; 3]).word().is_err());
        assert!(Batch(&[2, 0, 0, 0]).flag().is_err());
        assert!(Batch(&[255; 8]).bytes().is_err());
        assert!(Batch(&[1, 0, 0, 0, 3]).bytes().is_err());
        assert!(Batch(&[4, 0, 0, 0, 1, 2, 3, 4]).column::<f64>().is_err());
        assert!(Batch(&[0; 4]).fixed::<[f32; 16]>().is_err());
    }

    #[test]
    fn display_only_follow_accepts_camera_batches_and_rejects_scene_edits() {
        let mut bytes = Vec::new();
        // op 34 (follow: id=7, bodies=3), op 48 (anchor: count=1, rows=[0]), op 23 (draw)
        bytes.extend_from_slice(&34u32.to_le_bytes());
        bytes.extend_from_slice(&7u32.to_le_bytes());
        bytes.extend_from_slice(&3u32.to_le_bytes());
        bytes.extend_from_slice(&48u32.to_le_bytes());
        bytes.extend_from_slice(&1u32.to_le_bytes());
        bytes.extend_from_slice(&4u32.to_le_bytes());
        bytes.extend_from_slice(&0u32.to_le_bytes());
        bytes.extend_from_slice(&23u32.to_le_bytes());
        bytes.extend_from_slice(&64u32.to_le_bytes());
        bytes.extend_from_slice(&[0u8; 64]);
        bytes.extend_from_slice(&1u32.to_le_bytes());
        assert_eq!(Batch(&bytes).display_only_follow(), Some((7, 3)));

        // Adding a pose/time edit (op 12) disqualifies the fast path.
        let mut with_edit = Vec::new();
        with_edit.extend_from_slice(&12u32.to_le_bytes());
        with_edit.extend_from_slice(&1.0f32.to_bits().to_le_bytes());
        with_edit.extend_from_slice(&bytes);
        assert_eq!(Batch(&with_edit).display_only_follow(), None);
    }
}
