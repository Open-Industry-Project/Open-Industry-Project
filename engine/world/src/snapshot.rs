//! Complete world state snapshots for zero-step branching and fast timeline rewind.
//! PLC snapshots retain raw arena bytes and compiled images without holding Wasm instances.
use crate::{
    Components, Part, Tags, World, breakpoints, bridge, bus, cargo::Cargo, guided, layout::Contact,
    plc::GroupSnapshot, sensors::Grid,
};
use std::collections::{HashMap, HashSet};

const PARTIAL: &str = "A controller module's state cannot be shown to copy whole";

pub struct WorldSnapshot {
    contact: Option<Contact>,
    guided: Option<guided::Line>,
    bus: bus::Bus,
    cargo: Cargo,
    plc: Option<GroupSnapshot>,
    monitors: breakpoints::Monitors,
    inputs: Tags,
    driven: Tags,
    requested_drives: usize,
    commands: Tags,
    grid: Grid,
    components: Components,
    parts: Vec<Part>,
    reloaded_scripts: HashSet<String>,
    parents: HashMap<String, String>,
    facets: Vec<[f64; 16]>,
    hz: u32,
    steps: u64,
    guided_steps: u64,
    guided_frame: bool,
    scanned_through: u64,
    physics_time: std::time::Duration,
    plc_time: std::time::Duration,
}

impl WorldSnapshot {
    pub fn step(&self) -> u64 {
        self.steps
    }

    /// Approximate heap bytes retained by this snapshot, used to cap keyframe caches.
    pub fn approx_bytes(&self) -> usize {
        let contact = self
            .contact
            .as_ref()
            .map_or(0, |c| bridge::approx_bytes(c.0));
        let guided = self
            .guided
            .as_ref()
            .map_or(0, |g| g.products() * 256 + 16 * 1024);
        let plc = self.plc.as_ref().map_or(0, GroupSnapshot::approx_bytes);
        let parts = self.parts.len() * 512 + self.facets.len() * 128;
        let cargo = self.cargo.boxes.len() * 512;
        contact + guided + plc + parts + cargo + 16 * 1024
    }

    /// Build a fresh, independent world at the snapshotted step without replaying ticks.
    pub fn restore(&self) -> Result<World, String> {
        let contact = self.contact.clone();
        let mut cargo = self.cargo.clone();
        if let Some(c) = &contact {
            cargo.set_world(c.0);
        }
        let plc = self.plc.as_ref().map(GroupSnapshot::restore).transpose()?;
        Ok(World {
            thread: std::marker::PhantomData,
            contact,
            guided: self.guided.clone(),
            bus: self.bus.clone(),
            cargo,
            plc,
            monitors: self.monitors.clone(),
            inputs: self.inputs.clone(),
            driven: self.driven.clone(),
            requested_drives: self.requested_drives,
            commands: self.commands.clone(),
            grid: self.grid.clone(),
            components: self.components.clone(),
            parts: self.parts.clone(),
            reloaded_scripts: self.reloaded_scripts.clone(),
            parents: self.parents.clone(),
            facets: self.facets.clone(),
            hz: self.hz,
            steps: self.steps,
            guided_steps: self.guided_steps,
            guided_frame: self.guided_frame,
            recording: Default::default(),
            scanned_through: self.scanned_through,
            physics_time: self.physics_time,
            plc_time: self.plc_time,
        })
    }
}

impl World {
    pub fn snapshot(&self) -> Result<WorldSnapshot, String> {
        Ok(WorldSnapshot {
            contact: self.contact.clone(),
            guided: self.guided.clone(),
            bus: self.bus.clone(),
            cargo: self.cargo.clone(),
            plc: match &self.plc {
                Some(plc) => Some(plc.snapshot().ok_or(PARTIAL)?),
                None => None,
            },
            monitors: self.monitors.clone(),
            inputs: self.inputs.clone(),
            driven: self.driven.clone(),
            requested_drives: self.requested_drives,
            commands: self.commands.clone(),
            grid: self.grid.clone(),
            components: self.components.clone(),
            parts: self.parts.clone(),
            reloaded_scripts: self.reloaded_scripts.clone(),
            parents: self.parents.clone(),
            facets: self.facets.clone(),
            hz: self.hz,
            steps: self.steps,
            guided_steps: self.guided_steps,
            guided_frame: self.guided_frame,
            scanned_through: self.scanned_through,
            physics_time: self.physics_time,
            plc_time: self.plc_time,
        })
    }

    /// Restore in place, reusing contact handles and compiled PLC instances when compatible.
    pub fn restore_snapshot(&mut self, snap: &WorldSnapshot) -> Result<(), String> {
        match (&mut self.contact, &snap.contact) {
            (Some(dst), Some(src)) => bridge::restore_world(dst.0, src.0),
            (slot, src) => *slot = src.clone(),
        }
        let mut cargo = snap.cargo.clone();
        if let Some(c) = &self.contact {
            cargo.set_world(c.0);
        }
        match (&mut self.plc, &snap.plc) {
            (Some(dst), Some(src)) => src.restore_into(dst)?,
            (slot, Some(src)) => *slot = Some(src.restore()?),
            (slot, None) => *slot = None,
        }
        self.guided.clone_from(&snap.guided);
        self.bus.clone_from(&snap.bus);
        self.cargo = cargo;
        self.monitors.clone_from(&snap.monitors);
        self.inputs.clone_from(&snap.inputs);
        self.driven.clone_from(&snap.driven);
        self.requested_drives = snap.requested_drives;
        self.commands.clone_from(&snap.commands);
        self.grid.clone_from(&snap.grid);
        self.components.clone_from(&snap.components);
        self.parts.clone_from(&snap.parts);
        self.reloaded_scripts.clone_from(&snap.reloaded_scripts);
        self.parents.clone_from(&snap.parents);
        self.facets.clone_from(&snap.facets);
        self.hz = snap.hz;
        self.steps = snap.steps;
        self.guided_steps = snap.guided_steps;
        self.guided_frame = snap.guided_frame;
        self.scanned_through = snap.scanned_through;
        self.physics_time = snap.physics_time;
        self.plc_time = snap.plc_time;
        Ok(())
    }
}
