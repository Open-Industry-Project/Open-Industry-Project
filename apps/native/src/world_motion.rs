//! Publish complete solver samples to the renderer and lower-rate deltas to the editor.
use crate::ring::{self, Ring};
use oip_world::{
    World,
    presentation::{Presentation, ReviewMotion},
    session::Output,
};
use serde_json::{Value, json};
use std::collections::HashMap;

pub struct Publisher {
    ring: Ring,
    layout: u32,
    stream: u32,
    sent_stream: u32,
    editor_dirty: bool,
    revision: u64,
    grip_revision: u64,
    link_count: usize,
    lag_ms: f64,
    cadence_ms: f64,
    prev_live: bool,
    prev_sim_time: f64,
    prev_bodies: Vec<(u32, [f32; 7])>,
    prev_links: Vec<[f64; 7]>,
    prev_beams: Vec<(f64, u32)>,
    presentation: Presentation,
}

impl Publisher {
    pub fn open(name: &str) -> Result<Self, String> {
        let ring = Ring::open(name)?;
        ring.stop();
        Ok(Self {
            ring,
            layout: 0,
            stream: 0,
            sent_stream: 0,
            editor_dirty: false,
            revision: 0,
            grip_revision: 0,
            link_count: 0,
            lag_ms: 0.,
            cadence_ms: 0.,
            prev_live: false,
            prev_sim_time: 0.,
            prev_bodies: Vec::new(),
            prev_links: Vec::new(),
            prev_beams: Vec::new(),
            presentation: Presentation::default(),
        })
    }
}

impl Output for Publisher {
    const NATIVE: bool = true;

    fn catalog(&self) -> &[u8] {
        crate::CATALOG
    }

    fn send(header: &Value, poses: &[f32], arenas: &[&[u8]]) -> Result<(), String> {
        crate::worker::send_frame(header, poses, arenas)
    }

    fn stop(&mut self) {
        // A pause ends interpolation but preserves belt travel and UI deltas.
        self.ring.stop();
        self.stream = 0;
        self.prev_live = false;
        self.editor_dirty = false;
    }

    /// Fast-forward still needs every speed change for belt texture travel.
    fn compact_io(&mut self) {
        self.presentation.compact_io();
    }

    fn set_timing(&mut self, lag_ms: f64, cadence_ms: f64) {
        self.lag_ms = lag_ms;
        self.cadence_ms = cadence_ms;
    }

    fn track_drives(&mut self, world: &World) {
        // Drive changes need an immediate editor update for belt fabric and rollers,
        // without resetting the shared motion stream or snapping cargo interpolation.
        if self.presentation.track(world) {
            self.editor_dirty = true;
        }
    }

    fn drives(&self) -> ReviewMotion {
        self.presentation.drives()
    }

    fn rewind(&mut self, drives: ReviewMotion) {
        // Start another stream and layout, so nothing interpolates across the jump.
        self.stop();
        self.layout = 0;
        self.editor_dirty = true;
        self.presentation.rewind(drives);
    }

    fn sample(&mut self, world: &World, live: bool) -> Result<u32, String> {
        self.track_drives(world);
        if self.grip_revision != world.grip_revision() {
            self.grip_revision = world.grip_revision();
            self.editor_dirty = true;
        }
        let time = world.steps() as f64 / world.hz() as f64;
        let links: usize = world.motion_links().map(|(_, poses)| poses.len()).sum();
        let beams = world.motion_beams().count();
        if world.products() > ring::ROWS || links > ring::LINKS || beams > ring::BEAMS {
            self.ring.stop();
            self.prev_live = false;
            return Err("Native motion exceeds mapping capacity".into());
        }
        if self.revision != world.layout_revision() || links != self.link_count {
            self.revision = world.layout_revision();
            self.link_count = links;
            let bridged = if live
                && self.prev_live
                && time > self.prev_sim_time
                && time - self.prev_sim_time <= 0.25
            {
                let by_id: HashMap<u32, [f32; 7]> = self.prev_bodies.iter().copied().collect();
                let same_links = links == self.prev_links.len();
                let same_beams = beams == self.prev_beams.len();
                let prev_time = self.prev_sim_time;
                let prev_links = &self.prev_links;
                let prev_beams = &self.prev_beams;
                let fill_bridge = |data: &mut ring::Data| {
                    data.sim_time = prev_time;
                    data.len = world.products() as u32;
                    data.link_count = links as u32;
                    data.beam_count = beams as u32;
                    for (i, (pid, pose)) in world.motion().enumerate() {
                        let prev = by_id.get(&pid).unwrap_or(pose);
                        data.positions[3 * i..3 * i + 3].copy_from_slice(&prev[..3]);
                        data.rotations[4 * i..4 * i + 4].copy_from_slice(&prev[3..]);
                    }
                    if same_links {
                        data.links[..links].copy_from_slice(prev_links);
                    } else {
                        let mut at = 0;
                        for (_, poses) in world.motion_links() {
                            data.links[at..at + poses.len()].copy_from_slice(poses);
                            at += poses.len();
                        }
                    }
                    if same_beams {
                        for (i, &(dist, tint)) in prev_beams.iter().enumerate() {
                            data.beams[i] = dist;
                            data.beam_tints[i] = tint;
                        }
                    } else {
                        for (i, (_, _, distance, color, hit)) in world.motion_beams().enumerate() {
                            data.beams[i] = if hit { distance } else { -1. };
                            if !ring::valid_beam(data.beams[i]) {
                                return false;
                            }
                            data.beam_tints[i] = if hit {
                                let [r, g, b] = color.map(|c| (255. * c).round() as u8 as u32);
                                r << 16 | g << 8 | b
                            } else {
                                0
                            };
                        }
                    }
                    true
                };
                self.ring
                    .try_publish_bridge(self.cadence_ms, fill_bridge)
                    .or_else(|| self.ring.try_publish_bridge(self.cadence_ms, fill_bridge))
            } else {
                None
            };
            if let Some(bridge_id) = bridged {
                self.layout = bridge_id;
                self.stream = bridge_id;
                self.editor_dirty = true;
            } else {
                self.layout = 0;
                self.stream = 0;
            }
        }
        let ring = &mut self.ring;
        let scheduled = if live && self.cadence_ms > 0. {
            ring::ticks().saturating_sub(ring::ms_to_ticks(self.lag_ms))
        } else {
            0
        };
        let cadence_ms = self.cadence_ms;
        let fill = |data: &mut ring::Data| {
            data.sim_time = time;
            data.len = world.products() as u32;
            data.link_count = links as u32;
            data.beam_count = beams as u32;
            for (i, (_, pose)) in world.motion().enumerate() {
                data.positions[3 * i..3 * i + 3].copy_from_slice(&pose[..3]);
                data.rotations[4 * i..4 * i + 4].copy_from_slice(&pose[3..]);
            }
            let mut at = 0;
            for (_, poses) in world.motion_links() {
                data.links[at..at + poses.len()].copy_from_slice(poses);
                at += poses.len();
            }
            for (i, (_, _, distance, color, hit)) in world.motion_beams().enumerate() {
                data.beams[i] = if hit { distance } else { -1. };
                if !ring::valid_beam(data.beams[i]) {
                    return false;
                }
                data.beam_tints[i] = if hit {
                    let [r, g, b] = color.map(|c| (255. * c).round() as u8 as u32);
                    r << 16 | g << 8 | b
                } else {
                    0
                };
            }
            true
        };
        let id = ring
            .try_publish_timed(self.stream, live, scheduled, cadence_ms, fill)
            .or_else(|| ring.try_publish_timed(self.stream, live, scheduled, cadence_ms, fill))
            .ok_or("Could not publish native motion")?;
        if self.layout == 0 {
            self.layout = id;
        }
        if self.stream == 0 {
            self.stream = id;
        }
        self.prev_live = live;
        self.prev_sim_time = time;
        self.prev_bodies.clear();
        self.prev_bodies
            .extend(world.motion().map(|(pid, pose)| (pid, *pose)));
        self.prev_links.clear();
        for (_, poses) in world.motion_links() {
            self.prev_links.extend_from_slice(poses);
        }
        self.prev_beams.clear();
        for (_, _, distance, color, hit) in world.motion_beams() {
            let dist = if hit { distance } else { -1. };
            let tint = if hit {
                let [r, g, b] = color.map(|c| (255. * c).round() as u8 as u32);
                r << 16 | g << 8 | b
            } else {
                0
            };
            self.prev_beams.push((dist, tint));
        }
        Ok(id)
    }

    fn tick(
        &mut self,
        world: &World,
        live: bool,
        ui: bool,
    ) -> Result<Option<(Value, Vec<f32>)>, String> {
        let id = self.sample(world, live)?;
        // A new stream, drive ramp or grip edge needs an immediate editor update
        // without waiting for the regular 50 ms frame interval.
        if !ui && self.stream == self.sent_stream && !self.editor_dirty {
            return Ok(None);
        }
        self.sent_stream = self.stream;
        self.editor_dirty = false;
        let time = world.steps() as f64 / world.hz() as f64;
        let mut header = json!({
            "count": world.products(), "simTime": time,
            "nativePublication": id, "nativeLayout": self.layout,
            "nativeStream": self.stream
        });
        let poses = self.presentation.emit(world, self.layout, &mut header);
        Ok(Some((header, poses)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[ignore = "release probe with an exported factory plan"]
    fn publication_cost() {
        use std::{env, fs, hash::Hasher, time::Instant};
        let bytes = fs::read(env::var_os("OIP_PUBLICATION_PLAN").unwrap()).unwrap();
        let mut world = World::load(&bytes).unwrap();
        let name = format!(r"Local\OIP-publish-cost-{}", std::process::id());
        let mut publisher = Publisher::open(&name).unwrap();
        let mut hash = std::hash::DefaultHasher::new();
        let mut ui = Vec::new();
        let mut motion = Vec::new();
        for i in 0..600 {
            world.step().unwrap();
            let start = Instant::now();
            let frame = publisher.tick(&world, true, i % 3 == 0).unwrap();
            let us = start.elapsed().as_secs_f64() * 1e6;
            if let Some((header, poses)) = frame {
                ui.push(us);
                hash.write(&serde_json::to_vec(&header).unwrap());
                hash.write(bytemuck::cast_slice(&poses));
            } else {
                motion.push(us);
            }
        }
        for (name, mut times) in [("editor", ui), ("motion", motion)] {
            times.sort_by(f64::total_cmp);
            let n = times.len();
            if n > 0 {
                println!(
                    "{name} {n} p50 {:.2} p95 {:.2} us",
                    times[n / 2],
                    times[95 * n / 100]
                );
            }
        }
        println!("editor packet fingerprint {:016x}", hash.finish());
    }

    fn factory() -> World {
        let mut floor = [0f32; 25];
        floor[6] = 1.;
        floor[18] = 1.;
        floor[21..24].copy_from_slice(&[2., 0.1, 2.]);
        let product = json!({
            "kind":0,"product":"box","caps":0,"half":[0.25,0.25,0.25],
            "color":[1,0,0],"mass":3,"friction":0.5,"sensor":[],
            "pieces":[{"pose":[0,0,0,0,0,0,1],"geometry":[0,0,0.25,0.25,0.25,0]}]
        });
        let feed = json!({
            "id":"feed","run":"run","count":"made","pos":[1,1,0],"fwd":[1,0,0],
            "offset":[0,0,0],"yaw":0,"floor":-0.25,"periodSec":1,"disabled":false,
            "rearm":false,"keepSpacing":true,"spec":product
        });
        World::from_plan(json!({
            "version":1, "hz":60, "plc":null,
            "layout":{"bodies":[{"pieces":1,"words":floor.map(f32::to_bits)}],
                "floors":[1],"decks":[],"facets":[],"seams":[],"stock":[]},
            "parts":[{"id":"feed","packageId":"oip.box-spawner",
                "beams":[{"name":"eye","dir":[1,0,0],"origin":[0,1.25,0],"range":2}]}],
            "cargo":{"restitution":0, "stock":[], "units":[], "grips":[], "dispensers":[],
                "feeds":[feed]}
        }))
        .unwrap()
    }

    #[test]
    fn renderer_sees_every_step_and_editor_recovers_a_missed_birth() {
        let mut world = factory();
        let name = format!(r"Local\OIP-World-Motion-{}", std::process::id());
        let mut publisher = Publisher::open(&name).unwrap();
        let mut reader = Ring::open(&name).unwrap();
        let (initial, _) = publisher.tick(&world, false, true).unwrap().unwrap();
        assert_eq!(initial["ids"], json!([]));
        assert_eq!(reader.latest(), 0);
        world.step().unwrap();
        let intermediate = publisher.sample(&world, true).unwrap();
        let first = reader.latest();
        assert_eq!(first, intermediate);
        assert_ne!(first, 0);
        assert_eq!(reader.read(first).unwrap().data.len, 1);
        world.step().unwrap();
        let (header, poses) = publisher.tick(&world, true, false).unwrap().unwrap();
        let latest = reader.latest();
        assert_ne!(latest, first);
        let sample = reader.read(latest).unwrap();
        assert_eq!(header["nativePublication"], latest);
        assert_eq!(header["nativeLayout"], first);
        assert_eq!(header["nativeBeams"], json!([["feed", "eye"]]));
        assert_eq!(sample.data.beam_count, 1);
        assert_eq!(sample.data.beam_tints[0], 0xff0000);
        assert!((sample.data.beams[0] - 0.75).abs() < 1e-5);
        assert_eq!(header["colors"], json!([1., 0., 0.]));
        let detail = world.cargo_detail();
        assert_eq!(header["ids"], detail["ids"]);
        assert_eq!(detail["touching"], json!([[header["ids"][0], []]]));
        assert_eq!(detail["velocities"].as_array().unwrap().len(), 3);
        assert!(header.get("poseRows").is_none());
        assert_eq!(poses[..3], sample.data.positions[..3]);
        assert_eq!(poses[3..], sample.data.rotations[..4]);
        drop(sample);
        assert!(publisher.tick(&world, true, false).unwrap().is_none());
        publisher.stop();
        let (paused, poses) = publisher.tick(&world, false, true).unwrap().unwrap();
        assert_eq!(reader.latest(), 0);
        let paused_id = paused["nativePublication"].as_u64().unwrap() as u32;
        assert_eq!(paused["nativeStream"], paused_id);
        assert_eq!(paused["nativeLayout"], first);
        assert_eq!(reader.read(paused_id).unwrap().data.layout, paused_id);
        assert_eq!(paused["poseRows"], json!([]));
        assert!(paused.get("ids").is_none() && poses.is_empty());
    }
}
