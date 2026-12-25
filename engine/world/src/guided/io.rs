use super::{Part, PartRows, Source, Tags, list};
use crate::bus::{Bus, Input};
use crate::frame::Field;
use oip_cargo_geometry::host::{self as geo, Group, Session};
use oip_signals::Travel;
use serde::Deserialize;
use serde_json::Value;

type DriveSnapshot = (String, f64, Option<(f64, f64)>);

pub(super) fn key<'a>(v: &'a Value, k: &str) -> &'a str {
    v[k].as_str().unwrap_or_default()
}
pub(super) fn number(v: &Value) -> f64 {
    v.as_f64().unwrap_or_else(|| f64::from(v == true))
}
pub(super) fn row(parts: &PartRows<'_>, v: &Value) -> Result<usize, String> {
    let id = key(v, "id");
    parts
        .get(id)
        .copied()
        .ok_or_else(|| format!("Missing conveyor part {id}"))
}
#[derive(Clone, Deserialize)]
#[serde(from = "String")]
pub(super) struct Command {
    name: String,
    pub pin: Input,
}

impl From<String> for Command {
    fn from(name: String) -> Self {
        Self {
            name,
            pin: Input::default(),
        }
    }
}

impl From<&str> for Command {
    fn from(name: &str) -> Self {
        name.to_owned().into()
    }
}

impl Command {
    pub fn bind(&mut self, bus: &mut Bus, driven: &Tags) {
        self.pin = Input::bind(bus, driven, &self.name);
    }
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Encoder {
    pitch: f64,
    encoder_key: Field,
    pulse_key: Field,
    #[serde(skip)]
    slot: usize,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Drive {
    authored: f64,
    unit: f64,
    sign: f64,
    setpoint: Command,
    run: Command,
    running: Field,
    velocity: Field,
    rated: f64,
    accel_time: f64,
    decel_time: f64,
    speed_param: Field,
    fpm: bool,
    #[serde(default)]
    fpm_speed_param: Field,
    surface: String,
    encoder: Option<Encoder>,
    #[serde(skip)]
    speed: Option<f64>,
}

#[derive(Clone, Copy, Deserialize)]
struct Face {
    x: f64,
    y: f64,
    hx: f64,
    hy: f64,
    c: f64,
    s: f64,
}

#[derive(Clone)]
pub(super) struct BeltDeck {
    pub part: String,
    pub cx: f64,
    pub top_y: f64,
    pub cz: f64,
    pub hx: f64,
    pub hz: f64,
    pub cos: f64,
    pub sin: f64,
    faces: Vec<Face>,
}

impl BeltDeck {
    pub fn height(&self, x: f64) -> Option<f64> {
        if self.faces.is_empty() {
            return (x.abs() <= self.hx + 1e-6).then_some(self.top_y);
        }
        self.faces.iter().find_map(|p| {
            let along = (x - p.x + p.s * p.hy) / p.c;
            (along.abs() <= p.hx + 1e-6).then_some(p.y + p.c * p.hy + p.s * along)
        })
    }
}

#[derive(Clone)]
pub(super) struct Devices {
    drives: Vec<(usize, Drive)>,
    pub decks: Vec<BeltDeck>,
    pub speeds: Vec<f64>,
    encoders: Travel,
    readout: Session,
}

impl Devices {
    pub fn new(spec: &Value, parts: &PartRows<'_>) -> Result<Self, String> {
        let mut encoders = Travel::default();
        let mut drives = Vec::new();
        let mut decks = Vec::new();
        for belt in list(&spec["belts"])? {
            let mut drive: Drive = serde_json::from_value(belt["drive"].clone())
                .map_err(|e| format!("Invalid drive: {e}"))?;
            if let Some(e) = &mut drive.encoder {
                e.slot = encoders.travel_create(0., 0., 0., 0., false)
            }
            let yaw = number(&belt["yaw"]);
            let mut faces: Vec<Face> = belt
                .get("panels")
                .map(|panels| serde_json::from_value(panels.clone()))
                .transpose()
                .map_err(|e| format!("Invalid deck profile: {e}"))?
                .unwrap_or_default();
            // Belt colliders include both end drums. Flow attribution uses
            // the conveying surface from the tail to the head of the path.
            let drum = if drive.surface == "linear" {
                number(&belt["hy"])
            } else {
                0.
            };
            if let Some(first) = faces.first_mut() {
                first.hx -= drum / 2.;
                first.x += drum * first.c / 2.;
                first.y += drum * first.s / 2.;
            }
            if let Some(last) = faces.last_mut() {
                last.hx -= drum / 2.;
                last.x -= drum * last.c / 2.;
                last.y -= drum * last.s / 2.;
            }
            decks.push(BeltDeck {
                faces,
                part: key(belt, "id").to_owned(),
                cx: number(&belt["x"]),
                top_y: number(&belt["y"]) + number(&belt["hy"]),
                cz: number(&belt["z"]),
                hx: number(&belt["hx"]) - drum,
                hz: number(&belt["hz"]),
                cos: libm::cos(yaw),
                sin: libm::sin(yaw),
            });
            drives.push((row(parts, belt)?, drive));
        }
        Ok(Self {
            speeds: vec![0.; drives.len()],
            decks,
            drives,
            encoders,
            readout: Session::default(),
        })
    }

    pub fn bind_bus(&mut self, bus: &mut Bus, driven: &Tags) {
        for (_, drive) in &mut self.drives {
            drive.setpoint.bind(bus, driven);
            drive.run.bind(bus, driven);
        }
    }

    pub fn counting(&self) -> bool {
        self.drives
            .iter()
            .zip(&self.speeds)
            .any(|((_, drive), &speed)| speed != 0. && drive.encoder.is_some())
    }

    pub fn snapshots(&mut self) -> Vec<DriveSnapshot> {
        self.drives
            .iter()
            .enumerate()
            .map(|(i, (_, d))| {
                let encoder = d.encoder.as_ref().map(|e| {
                    (
                        self.encoders.travel_odo(e.slot),
                        self.encoders.travel_since(e.slot),
                    )
                });
                (self.decks[i].part.clone(), self.speeds[i], encoder)
            })
            .collect()
    }

    pub fn advance(&mut self, parts: &mut [Part], dt: f64, bus: &Bus) -> bool {
        let mut changed = false;
        for (i, (part, d)) in self.drives.iter_mut().enumerate() {
            let frame = &mut parts[*part].frame;
            let manual = d.setpoint.name.is_empty();
            let gate = d.run.pin.driven();
            let target = if !d.run.pin.enabled(bus) {
                0.
            } else if manual {
                d.authored
            } else {
                d.setpoint.pin.value(bus) * d.unit
            };
            let before = d.speed.unwrap_or(if manual && !gate { target } else { 0. });
            if d.speed != Some(target) {
                let v = oip_kernel::ramp(before, target, d.rated, d.accel_time, d.decel_time, dt);
                d.speed = Some(v);
                let mut sample = [v, d.sign, d.rated, d.unit];
                self.readout
                    .command(Group::Geometry, &mut sample, || geo::drive_samples());
                let [speed, moving, velocity, fpm] = sample;
                frame.speed = Some(speed);
                self.speeds[i] = speed;
                changed = true;
                d.running.set(&mut frame.tags, moving != 0.);
                d.velocity.set(&mut frame.tags, velocity);
                if d.fpm {
                    d.fpm_speed_param.set(&mut frame.values, fpm)
                }
                if !d.fpm || d.surface == "roller" {
                    d.speed_param.set(&mut frame.values, speed)
                }
            }
            if let Some(e) = &mut d.encoder {
                let pulse = self
                    .encoders
                    .travel_command(e.slot, dt, self.speeds[i], e.pitch);
                e.pulse_key.set(&mut frame.tags, pulse);
                e.encoder_key
                    .set(&mut frame.tags, self.encoders.travel_odo(e.slot));
            }
        }
        changed
    }
}

#[derive(Clone)]
pub(super) struct Ray {
    pub part: usize,
    pub id: String,
    pub name: String,
    tag: Field,
    lamp: Field,
    inverted: bool,
    measurement: Value,
    pub origin: [f64; 3],
    pub dir: [f64; 3],
    pub distance: f64,
    pub hit: bool,
    pub cargo: Option<u32>,
    pub color: [f64; 3],
}

/// A bank exports its individual beams and the closest blocked beam under the link name.
#[derive(Clone)]
pub(super) struct Curtain {
    part: usize,
    rows: Vec<usize>,
    pub nearest: usize,
    pub beam: String,
    tag: Field,
    pub muting: Command,
    lamps: [Field; 3],
}

impl Curtain {
    pub fn collect(eyes: &[Value], rays: &[Ray]) -> Vec<Self> {
        let mut groups: Vec<Self> = Vec::new();
        for (i, eye) in eyes.iter().enumerate() {
            let c = &eye["curtain"];
            if !c.is_object() {
                continue;
            }
            let part = rays[i].part;
            if let Some(group) = groups.iter_mut().find(|g| g.part == part) {
                group.rows.push(i);
            } else {
                groups.push(Self {
                    part,
                    rows: vec![i],
                    nearest: i,
                    beam: key(c, "beam").into(),
                    tag: key(c, "tag").into(),
                    muting: key(c, "muting").into(),
                    lamps: ["clearLamp", "stopLamp", "mutingLamp"].map(|k| key(c, k).into()),
                });
            }
        }
        groups
    }

    pub fn combine(&mut self, rays: &[Ray], parts: &mut [Part], bus: &Bus) {
        self.nearest = self.rows[0];
        for &i in &self.rows[1..] {
            let previous = &rays[self.nearest];
            if rays[i].hit && (!previous.hit || rays[i].distance < previous.distance) {
                self.nearest = i;
            }
        }
        let clear = !rays[self.nearest].hit;
        let frame = &mut parts[self.part].frame;
        self.tag.set(&mut frame.tags, clear);
        for (lamp, v) in
            self.lamps
                .iter_mut()
                .zip([clear, !clear, self.muting.pin.value(bus) != 0.])
        {
            lamp.set(&mut frame.lamps, v);
        }
    }
}

impl Ray {
    pub fn new(eye: &Value, parts: &PartRows<'_>) -> Result<Self, String> {
        let vec3 = |keys: [&str; 3]| keys.map(|k| number(&eye[k]));
        Ok(Self {
            part: row(parts, eye)?,
            id: key(eye, "id").to_owned(),
            name: key(eye, "beam").to_owned(),
            tag: if eye["curtain"].is_object() {
                Field::default()
            } else {
                key(eye, "tag").into()
            },
            lamp: key(eye, "lamp").into(),
            inverted: eye["normallyClosed"] == true,
            measurement: eye["measurement"].clone(),
            origin: vec3(["x", "y", "z"]),
            dir: vec3(["dx", "dy", "dz"]),
            distance: number(&eye["range"]),
            hit: false,
            cargo: None,
            color: [0.; 3],
        })
    }

    pub fn sense(
        &mut self,
        parts: &mut [Part],
        source: Option<&Source>,
        cargo: Option<u32>,
        distance: f64,
    ) {
        let f = &mut parts[self.part].frame;
        self.distance = distance;
        self.hit = source.is_some();
        self.cargo = cargo;
        self.color = source.map_or([0.; 3], |s| s.color);
        self.lamp.set(&mut f.lamps, self.hit);
        let value = if self.measurement == "distance" {
            distance.into()
        } else if let Some(colors) = self.measurement["colors"].as_array() {
            let mut selected = 0;
            let mut best = f64::INFINITY;
            if self.hit {
                for (i, c) in colors.iter().enumerate() {
                    let rgb = c.as_u64().unwrap_or_default();
                    let mut delta = 0f64;
                    for (k, &v) in self.color.iter().enumerate() {
                        let channel = (rgb >> (16 - k * 8)) & 255;
                        delta = delta.max((255. * v - channel as f64).abs());
                    }
                    if delta <= number(&self.measurement["tolerance"]) && delta < best {
                        selected = i + 1;
                        best = delta;
                    }
                }
            }
            Value::from(selected)
        } else {
            Value::from(self.hit != self.inverted)
        };
        self.tag.set(&mut f.tags, value);
    }
}
