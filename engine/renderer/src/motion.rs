//! Sparse renderer inputs. Both targets decode the same records, validate
//! them before playback and upload only the final values on a seek.
use crate::{
    Renderer,
    scene::{Instance, Scene},
};
use std::mem::size_of;

struct Sample {
    time: f32,
    rows: Vec<u32>,
    values: Vec<Instance>,
}

pub struct Motion {
    frames: Vec<Sample>,
    original: Vec<Instance>,
    touched: Vec<u32>,
    next: usize,
    capacity: usize,
}

fn word(bytes: &mut &[u8]) -> Result<u32, String> {
    let Some((head, tail)) = bytes.split_first_chunk::<4>() else {
        return Err("Incomplete motion header".into());
    };
    *bytes = tail;
    Ok(u32::from_le_bytes(*head))
}

impl Motion {
    pub fn parse(mut bytes: &[u8], scene: &Scene) -> Result<Self, String> {
        if bytes.len() > 128 * 1024 * 1024 || word(&mut bytes)? != u32::from_le_bytes(*b"OIM1") {
            return Err("Invalid motion stream".into());
        }
        let n = word(&mut bytes)? as usize;
        if n != scene.instances.len() || word(&mut bytes)? != scene.layout_key() {
            return Err("The clip was captured with a different scene".into());
        }
        let count = word(&mut bytes)? as usize;
        if count == 0 || count > 1_000_000 || count > bytes.len() / 8 {
            return Err("Invalid motion frame count".into());
        }
        let mut touched = vec![false; n];
        let mut frames = Vec::with_capacity(count);
        let mut last = 0.;
        for _ in 0..count {
            let time = f32::from_bits(word(&mut bytes)?);
            let len = word(&mut bytes)? as usize;
            if time <= last
                || !time.is_finite()
                || len > n
                || len > bytes.len() / (4 + size_of::<Instance>())
            {
                return Err("Invalid motion sample".into());
            }
            last = time;
            let rows = crate::scene::table::<u32>(&mut bytes, len)?;
            let values = crate::scene::table::<Instance>(&mut bytes, len)?;
            for (&index, value) in rows.iter().zip(&values) {
                if index as usize >= n || !value.valid() {
                    return Err("Invalid motion row".into());
                }
                touched[index as usize] = true;
            }
            frames.push(Sample { time, rows, values });
        }
        if !bytes.is_empty() {
            return Err("Trailing motion bytes".into());
        }
        let touched: Vec<_> = touched
            .into_iter()
            .enumerate()
            .filter_map(|(i, moved)| moved.then_some(i as u32))
            .collect();
        let original = touched
            .iter()
            .map(|&i| scene.instances[i as usize])
            .collect();
        Ok(Self {
            frames,
            original,
            touched,
            next: 0,
            capacity: n,
        })
    }

    pub fn times(&self) -> Vec<f32> {
        self.frames.iter().map(|s| s.time).collect()
    }

    pub fn seek(&mut self, renderer: &mut Renderer, time: f32) -> Result<(), String> {
        let changed = self.apply(&mut renderer.scene, time)?;
        renderer.upload_rows(changed);
        Ok(())
    }

    pub(crate) fn apply(&mut self, scene: &mut Scene, time: f32) -> Result<&[u32], String> {
        if self.capacity != scene.instances.len() {
            return Err("Scene layout changed".into());
        }
        if !time.is_finite() || time < 0. {
            return Err("Invalid playback position".into());
        }
        let end = self.frames.partition_point(|s| s.time <= time);
        if self.next == end {
            return Ok(&[]);
        }
        let single = end == self.next + 1;
        if end < self.next {
            self.next = 0;
            for (&id, &value) in self.touched.iter().zip(&self.original) {
                scene.instances[id as usize] = value;
            }
        }
        for sample in &self.frames[self.next..end] {
            for (&id, &value) in sample.rows.iter().zip(&sample.values) {
                scene.instances[id as usize] = value;
            }
        }
        self.next = end;
        Ok(if single {
            &self.frames[end - 1].rows
        } else {
            &self.touched
        })
    }
}
