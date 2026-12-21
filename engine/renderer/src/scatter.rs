use crate::scene::Instance;
use wgpu::BufferUsages as Usage;

// Starting a compute pass costs more than a few direct queue writes.
const MAX_WRITES: usize = 24;

// A later motion must keep an earlier paint and a translation must keep
// an earlier rotation. The final row needs the union of their fields.
#[derive(Clone, Copy, Default, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum Change {
    #[default]
    None,
    Translation,
    Transform,
    Full,
}

#[derive(Default)]
pub(crate) struct Pending {
    rows: Vec<u32>,
    marked: Vec<Change>,
    transforms: usize,
    full: usize,
    words: Vec<u32>,
    pipeline: Option<wgpu::ComputePipeline>,
    source: Option<wgpu::Buffer>,
    group: Option<wgpu::BindGroup>,
}

fn pipeline(device: &wgpu::Device) -> wgpu::ComputePipeline {
    let shader = device.create_shader_module(wgpu::include_wgsl!("scatter.wgsl"));
    device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
        label: Some("Scatter poses"),
        layout: None,
        module: &shader,
        entry_point: Some("scatter"),
        compilation_options: Default::default(),
        cache: None,
    })
}

impl Pending {
    pub fn buffer_bytes(&self) -> u64 {
        self.source.as_ref().map_or(0, wgpu::Buffer::size)
    }

    // New tables already include pending edits. Drop the binding to the old
    // destination but reuse the device pipeline across project changes.
    pub(crate) fn replace_tables(&mut self, clear: bool) {
        if clear {
            *self = Self {
                pipeline: self.pipeline.take(),
                ..Self::default()
            };
        } else {
            self.group = None;
            self.discard();
        }
    }

    fn discard(&mut self) {
        self.full = 0;
        self.transforms = 0;
        for row in self.rows.drain(..) {
            self.marked[row as usize] = Change::None;
        }
    }

    pub(crate) fn enqueue(&mut self, rows: &[u32], count: usize, change: Change) -> bool {
        let first = self.rows.is_empty();
        if first
            && (rows.len() <= MAX_WRITES
                || change == Change::Full
                    && rows
                        .windows(2)
                        .filter(|w| w[1] != w[0] + 1)
                        .nth(MAX_WRITES - 1)
                        .is_none())
        {
            return false;
        }
        self.marked.resize(count, Change::None);
        for &row in rows {
            let marked = &mut self.marked[row as usize];
            if *marked >= change {
                continue;
            }
            if *marked == Change::None {
                self.rows.push(row);
            }
            if change == Change::Transform {
                self.transforms += 1;
            } else if change == Change::Full {
                self.full += 1;
                self.transforms -= usize::from(*marked == Change::Transform);
            }
            *marked = change;
        }
        true
    }

    // Consecutive cups or cases often share the same three matrix columns.
    // Compare the final float bits so the scatter produces identical instances.
    fn pack(&mut self, poses: &[Instance]) {
        let full = std::mem::take(&mut self.full);
        let transforms = std::mem::take(&mut self.transforms);
        let translations = self.rows.len() - full - transforms;
        let start = (4 + full + transforms).next_multiple_of(4);
        let mut full_index = 0;
        let mut rotated = start + 20 * full;
        let mut shifted = rotated + 4 * transforms;
        let mut ptr = 4 + full;
        self.words.clear();
        self.words
            .reserve(shifted + 4 * translations + 12 * transforms);
        self.words
            .extend([full as u32, translations as u32, transforms as u32, 0]);
        self.words.resize(shifted + 4 * translations, 0);
        let mut basis = None;
        for row in self.rows.drain(..) {
            let i = row as usize;
            match std::mem::take(&mut self.marked[i]) {
                Change::Full => {
                    self.words[4 + full_index] = row;
                    let dest = start + 20 * full_index;
                    self.words[dest..dest + 20]
                        .copy_from_slice(bytemuck::cast_slice(&poses[i..=i]));
                    full_index += 1;
                }
                change => {
                    let m: &[u32] = bytemuck::cast_slice(&poses[i].model);
                    let dest = if change == Change::Transform {
                        let columns = &m[..12];
                        if basis != Some(columns) {
                            self.words.extend_from_slice(columns);
                            basis = Some(columns);
                        }
                        self.words[ptr] = (self.words.len() / 4 - 3) as u32;
                        ptr += 1;
                        rotated += 4;
                        rotated - 4
                    } else {
                        shifted += 4;
                        shifted - 4
                    };
                    self.words[dest..dest + 4].copy_from_slice(&[row, m[12], m[13], m[14]]);
                }
            }
        }
    }

    pub(crate) fn flush(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        encoder: &mut wgpu::CommandEncoder,
        dest: &wgpu::Buffer,
        poses: &[Instance],
        stamps: Option<(&wgpu::QuerySet, u32)>,
    ) -> bool {
        let count = self.rows.len();
        if count == 0 {
            return false;
        }
        // Dense edits would consume more temporary space than a full upload.
        if self.full * 2 >= poses.len() {
            queue.write_buffer(dest, 0, bytemuck::cast_slice(poses));
            self.discard();
            return false;
        }
        self.pack(poses);
        let bytes = bytemuck::cast_slice(&self.words);
        let size = bytes.len() as u64;
        if self.buffer_bytes() < size {
            self.source = Some(device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("Changed poses"),
                size: size.next_power_of_two(),
                usage: Usage::STORAGE | Usage::COPY_DST,
                mapped_at_creation: false,
            }));
            self.group = None;
        }
        let pipeline = self.pipeline.get_or_insert_with(|| pipeline(device));
        let source = self.source.as_ref().unwrap();
        let group = self.group.get_or_insert_with(|| {
            crate::group(
                device,
                &pipeline.get_bind_group_layout(0),
                &[(0, source), (1, dest)],
            )
        });
        queue.write_buffer(source, 0, bytes);
        let mut pass = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
            label: Some("Scatter poses"),
            timestamp_writes: stamps.map(|(q, i)| wgpu::ComputePassTimestampWrites {
                query_set: q,
                beginning_of_pass_write_index: Some(i),
                end_of_pass_write_index: None,
            }),
        });
        pass.set_pipeline(pipeline);
        pass.set_bind_group(0, &*group, &[]);
        pass.dispatch_workgroups((count as u32).div_ceil(64), 1, 1);
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bytemuck::Zeroable;

    #[test]
    fn translations_keep_full_updates_in_both_orders() {
        let mut staged = Pending::default();
        let mut poses = vec![Instance::zeroed(); 200];
        let ids: Vec<_> = (0..100).collect();
        assert!(staged.enqueue(&ids, poses.len(), Change::Translation));
        assert!(staged.enqueue(&[5, 7, 7], poses.len(), Change::Full));
        assert!(staged.enqueue(&ids, poses.len(), Change::Translation));
        for (i, pose) in poses.iter_mut().enumerate() {
            pose.model[12] = i as f32;
            pose.color[0] = 1.;
        }
        staged.pack(&poses);
        assert_eq!(&staged.words[..6], &[2, 98, 0, 0, 5, 7]);
        assert_eq!(staged.words.len(), 8 + 2 * 20 + 98 * 4);
        assert_eq!(
            bytemuck::cast_slice::<_, Instance>(&staged.words[8..48]),
            &[poses[5], poses[7]]
        );
        for (packed, id) in staged.words[48..]
            .as_chunks::<4>()
            .0
            .iter()
            .zip(ids.into_iter().filter(|&i| i != 5 && i != 7))
        {
            assert_eq!(packed, &[id, (id as f32).to_bits(), 0, 0]);
        }
        assert_eq!(staged.full, 0);
        assert!(staged.marked.iter().all(|&m| m == Change::None));
    }

    #[test]
    fn repeated_bases_keep_new_paint_and_late_translations() {
        let mut staged = Pending::default();
        let ids: Vec<_> = (0..48).collect();
        let mut poses = vec![Instance::zeroed(); ids.len()];
        for (i, pose) in poses.iter_mut().enumerate() {
            pose.model[0] = if i < 24 { -1. } else { 1. };
            pose.model[12] = i as f32;
            pose.model[15] = 1.;
        }
        assert!(staged.enqueue(&ids, poses.len(), Change::Transform));
        assert!(staged.enqueue(&[1, 11], poses.len(), Change::Full));
        assert!(staged.enqueue(&ids, poses.len(), Change::Translation));
        assert!(staged.enqueue(&ids, poses.len(), Change::Transform));
        staged.pack(&poses);
        assert_eq!(&staged.words[..6], &[2, 0, 46, 0, 1, 11]);
        let first_basis = 4 + 48 + 20 * 2 + 46 * 4;
        assert_eq!(staged.words.len(), first_basis + 24);
        assert!(
            staged.words[6..28]
                .iter()
                .all(|&index| index * 4 == first_basis as u32)
        );
        assert!(
            staged.words[28..52]
                .iter()
                .all(|&index| index * 4 == first_basis as u32 + 12)
        );
    }

    #[test]
    fn replacing_a_mixed_batch_leaves_no_transform_offsets() {
        let mut staged = Pending::default();
        let ids: Vec<_> = (0..64).collect();
        let poses = vec![Instance::zeroed(); 64];
        assert!(staged.enqueue(&ids, 64, Change::Transform));
        assert!(staged.enqueue(&ids[..40], 64, Change::Full));
        staged.discard();
        assert!(staged.enqueue(&ids, 64, Change::Translation));
        staged.pack(&poses);
        assert_eq!(&staged.words[..4], &[0, 64, 0, 0]);
    }

    #[test]
    fn sparse_updates_keep_the_last_edit_across_batches() {
        let mut staged = Pending::default();
        let mut poses = vec![Instance::zeroed(); 256];
        let ids: Vec<_> = (0..97).rev().step_by(2).collect();
        assert!(!staged.enqueue(&(0..97).collect::<Vec<_>>(), poses.len(), Change::Full));
        assert!(staged.enqueue(&ids, poses.len(), Change::Full));
        assert!(staged.enqueue(&ids[0..1], poses.len(), Change::Full));
        for &id in &ids {
            poses[id as usize].color[1] = id as f32;
        }
        staged.pack(&poses);
        assert_eq!(staged.words[0], ids.len() as u32);
        assert_eq!(&staged.words[4..4 + ids.len()], ids);
        let offset = (4 + ids.len()).next_multiple_of(4);
        let packed: &[Instance] = bytemuck::cast_slice(&staged.words[offset..]);
        for (i, &id) in ids.iter().enumerate() {
            assert_eq!(packed[i], poses[id as usize]);
        }
        assert!(staged.enqueue(&ids, poses.len(), Change::Full));
        assert_eq!(staged.rows, ids);
        staged.replace_tables(false);
        assert!(!staged.enqueue(&ids[..1], 512, Change::Full));
        assert!(staged.enqueue(&ids, 512, Change::Full));
        assert_eq!(staged.rows, ids);
        staged.replace_tables(true);
        assert!(staged.rows.is_empty() && staged.marked.is_empty() && staged.words.is_empty());
        assert!(!staged.enqueue(&[0], 1, Change::Full));
    }
}
