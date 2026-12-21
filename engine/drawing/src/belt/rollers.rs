//! Curved and spur roller beds share the tube and socket profiles. The curved
//! bed tapers its tubes, while the spur clips them to its splayed end faces.
use super::{Error, MAX_INSTANCES, Mesh, Pair, Part};
use crate::math::{atan2, cos, max, min, sin};
use crate::primitives::lathe;
use std::f64::consts::{PI, TAU};

const LIGHT: Pair = [0.024, 0.075];
const RAIL_INSET: f64 = 0.002;
const PROFILE: [Pair; 7] = [
    [0., 0.938],
    [0.063, 0.938],
    [0.074, 0.9199],
    [0.104, 0.9199],
    [0.109, 0.9371],
    [0.117, 0.9371],
    [0.12, 0.9351],
];

struct Roller {
    x: f64,
    z: f64,
    length: f64,
    yaw: f64,
}

// Walk from the inner hub to the outer hub, including the bearing recesses.
fn tube(inner: f64, outer: f64) -> Result<Mesh, Error> {
    let end = PROFILE[0][1];
    let profile: [Pair; 14] = std::array::from_fn(|i| {
        let [r, z] = PROFILE[i.min(13 - i)];
        let z = if i < 7 { -z } else { z };
        [r * (inner + (outer - inner) * (z + end) / (2. * end)), z]
    });
    let mut mesh = Mesh::default();
    lathe(&mut mesh, &profile, 2, 18, true, PI / 18., [0.; 3])?;
    Ok(mesh)
}

fn socket() -> Result<Mesh, Error> {
    let seat = [
        [0.82, -0.5],
        [0.82, -0.065],
        [1.62, -0.065],
        [1.62, 0.135],
        [1.46, 0.16],
        [0.88, 0.16],
    ];
    let head = [
        [1.24, 0.15],
        [1.24, 0.46],
        [1.04, 0.5],
        [0.56, 0.5],
        [0.56, 0.32],
        [0., 0.32],
    ];
    let mut mesh = Mesh::default();
    lathe(&mut mesh, &seat, 2, 10, true, 0., [0.; 3])?;
    lathe(&mut mesh, &head, 2, 6, false, 0., [0.; 3])?;
    Ok(mesh)
}

fn yaw(angle: f64) -> [f64; 4] {
    [0., sin(angle / 2.), 0., cos(angle / 2.)]
}

fn bank(
    rollers: &[Roller],
    hw: f64,
    axle: f64,
    radius: f64,
    taper: Option<Pair>,
) -> Result<Vec<Part>, Error> {
    let [inner, outer] = taper.unwrap_or([radius; 2]);
    let mut tubes = Part::new(7, tube(inner / radius, outer / radius)?);
    let mut stubs = Part::new(8, socket()?);
    tubes.spin = radius;
    stubs.spin = radius;
    let scale = radius / 0.12;
    let stub = min(radius * 0.34, inner * 0.6);
    let size = Some([stub, stub, 0.01 + 0.02 + 0.015]);
    let protrude = hw + (0.01 + 0.02 - 0.015) / 2. - axle / 2.;
    // Tip the thicker end down to keep each cone's top level with the bed.
    let tilt = atan2(outer - inner, max(0.01, axle));
    let (sh, ch) = (sin(tilt / 2.), cos(tilt / 2.));
    let (drop, flat) = (sin(tilt), cos(tilt));
    for r in rollers {
        let mut q = yaw(r.yaw);
        if taper.is_some() {
            q = [q[3] * sh, q[1] * ch, -q[1] * sh, q[3] * ch];
        }
        tubes.instance(
            [r.x, -radius, r.z],
            Some(q),
            Some([scale, scale, max(0.01, r.length) / (2. * 0.9371)]),
        )?;
        let offset = r.length / 2. + protrude;
        let dx = sin(r.yaw) * offset * flat;
        let dz = cos(r.yaw) * offset * flat;
        let dy = offset * drop;
        stubs.instance([r.x + dx, -radius - dy, r.z + dz], Some(q), size)?;
        // Turn the opposite socket out about the roller's local Y axis.
        let reverse = [-q[2], q[3], q[0], -q[1]];
        stubs.instance([r.x - dx, -radius + dy, r.z - dz], Some(reverse), size)?;
    }
    Ok(vec![tubes, stubs])
}

pub(super) fn curved(hw: f64, rc: f64, sweep: f64) -> Result<Vec<Part>, Error> {
    let [r, pitch] = LIGHT;
    let length = max(2. * hw - 2. * RAIL_INSET, 0.01);
    let step = pitch / max(rc, 0.01);
    // Two adjacent beds leave one pitch across their joint.
    let edge = min((pitch / 2.) / max(rc, 0.01), sweep / 2.);
    let span = max(sweep - 2. * edge, 0.);
    let count = if span > 1e-6 {
        max(2., (span / step - 1e-9).ceil() + 1.) as usize
    } else {
        1
    };
    if count > MAX_INSTANCES / 3 {
        return Err(Error::Instances);
    }
    let mut rollers = Vec::with_capacity(count);
    for i in 0..count {
        let angle = if count > 1 {
            edge + (span * i as f64) / (count - 1) as f64
        } else {
            sweep / 2.
        };
        rollers.push(Roller {
            x: rc * cos(angle),
            z: -rc * sin(angle),
            yaw: angle + PI / 2.,
            length,
        });
    }
    let taper = [r * (rc - length / 2.) / rc, r * (rc + length / 2.) / rc];
    bank(&rollers, hw, length, r, Some(taper))
}

// Clip the tube's leading and trailing edges, keeping the cap 10 mm inside
// each splayed face. A tube shorter than 20 mm is a sliver at a corner.
fn clip(x: f64, hw: f64, length: f64, tf: f64, tb: f64, r: f64) -> Option<Roller> {
    let mut lo = -hw + RAIL_INSET;
    let mut hi = hw - RAIL_INSET;
    if tf > 1e-6 {
        lo = max(lo, (x + r - length / 2.) / tf + 0.01);
    } else if tf < -1e-6 {
        hi = min(hi, (x + r - length / 2.) / tf - 0.01);
    } else if x + r > length / 2. + 1e-9 {
        return None;
    }
    if tb > 1e-6 {
        hi = min(hi, (x - r + length / 2.) / tb - 0.01);
    } else if tb < -1e-6 {
        lo = max(lo, (x - r + length / 2.) / tb + 0.01);
    } else if x - r < -length / 2. - 1e-9 {
        return None;
    }
    (hi - lo > 0.02).then_some(Roller {
        x,
        z: (lo + hi) / 2.,
        length: hi - lo,
        yaw: 0.,
    })
}

fn half_ring(radius: f64, cord_radius: f64) -> Result<Mesh, Error> {
    let mut mesh = Mesh::default();
    let section = [0, 1, 2, 3, 4, 5].map(|j| {
        let v = TAU * j as f64 / 6.;
        [radius + cord_radius * cos(v), cord_radius * sin(v)]
    });
    for i in 0..=8 {
        let u = PI * i as f64 / 8.;
        let (s, c) = (sin(u), cos(u));
        for [r, z] in section {
            mesh.vertex([-r * s, r * c, z], 0., 0.)?;
        }
    }
    for i in 0..8 {
        for j in 0..6 {
            let a = i * 6 + j;
            let b = i * 6 + (j + 1) % 6;
            mesh.face(&[a, a + 6, b + 6, b])?;
        }
    }
    Ok(mesh)
}

fn drive_bands(rollers: &[Roller], hw: f64, r: f64) -> Result<[Part; 2], Error> {
    let cord = r * (1. / 5.);
    let outer = hw - RAIL_INSET - r * (5. / 6.);
    let grooves = [outer, outer - r * (3. / 4.)];
    let loop_radius = r - cord * 0.2;
    let mut arcs = Part::new(9, half_ring(loop_radius, cord / 2.)?);
    let mut strand = Mesh::default();
    lathe(
        &mut strand,
        &[[1., -0.5], [1., 0.5]],
        0,
        6,
        true,
        0.,
        [0.; 3],
    )?;
    let mut strands = Part::new(9, strand);
    // Axles run along Z. A pair alternates grooves even when clipping removes
    // its band. Skip gaps wider than one and a half times the tightest pair.
    let mut shortest = f64::INFINITY;
    let mut pairs = Vec::new();
    for (i, pair) in rollers.windows(2).enumerate() {
        let (a, b) = (&pair[0], &pair[1]);
        let z = grooves[i % 2];
        if (z - a.z).abs() > a.length / 2. - cord || (z - b.z).abs() > b.length / 2. - cord {
            continue;
        }
        let span = b.x - a.x;
        if span < 1e-4 {
            continue;
        }
        shortest = min(shortest, span);
        pairs.push((a.x, z, span));
    }
    // The band heading is atan2(-deltaZ, deltaX) on parallel axles.
    let forward = Some(yaw(-0.));
    let backward = Some(yaw(PI));
    for (x, z, span) in pairs {
        if span > shortest * 1.5 {
            continue;
        }
        let end = x + span;
        arcs.instance([end, -r, z], backward, None)?;
        arcs.instance([x, -r, z], forward, None)?;
        let mid = (x + end) / 2.;
        let scale = Some([span, cord / 2., cord / 2.]);
        strands.instance([mid, -r + loop_radius, z], forward, scale)?;
        strands.instance([mid, -r - loop_radius, z], forward, scale)?;
    }
    Ok([arcs, strands])
}

pub(super) fn spur(
    hw: f64,
    length: f64,
    tf: f64,
    tb: f64,
    class: usize,
) -> Result<Vec<Part>, Error> {
    let [r, pitch] = match class {
        1 => [0.03, 0.1],
        2 => [0.04, 0.13],
        _ => LIGHT,
    };
    let reach = tf.abs() * hw + tb.abs() * hw;
    let end = length / 2. + reach;
    let mut k = ((-length / 2. - reach) / pitch).ceil();
    if !k.is_finite() || k.abs() > (crate::MAX_STEPS / 2) as f64 {
        return Err(Error::Steps);
    }
    let mut rollers = Vec::new();
    while k * pitch <= end + 1e-6 {
        if let Some(roller) = clip(k * pitch, hw, length, tf, tb, r) {
            if rollers.len() >= MAX_INSTANCES / 3 {
                return Err(Error::Instances);
            }
            rollers.push(roller);
        }
        k += 1.;
    }
    let mut parts = bank(&rollers, hw, 2. * hw - 2. * RAIL_INSET, r, None)?;
    parts.extend(drive_bands(&rollers, hw, r)?);
    Ok(parts)
}
