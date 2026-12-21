//! Driving links, mounted collision bodies and moving beams share the
//! same f64 world poses. Narrow once, when writing a solver target.
use super::geometry::{Pose, V, add, apply, vec};

fn instance(link: Pose, local: Pose, scale: f64) -> Pose {
    let [x, y, z, w] = link.q;
    let [a, b, c, d] = local.q;
    let [u, v, r] = local.p.map(|p| p * scale);
    let tx = 2. * (y * r - z * v);
    let ty = 2. * (z * u - x * r);
    let tz = 2. * (x * v - y * u);
    // Array carriers add the body origin before the rotation terms.
    Pose {
        p: [
            link.p[0] + u + w * tx + (y * tz - z * ty),
            link.p[1] + v + w * ty + (z * tx - x * tz),
            link.p[2] + r + w * tz + (x * ty - y * tx),
        ],
        q: [
            w * a + x * d + y * c - z * b,
            w * b - x * c + y * d + z * a,
            w * c + x * b - y * a + z * d,
            w * d - x * a - y * b - z * c,
        ],
    }
}

// Match the scaled, compensated sum of squares used for an FK direction.
fn unit(dir: V) -> V {
    let m = dir[0].abs().max(dir[1].abs()).max(dir[2].abs());
    if m == 0. {
        return dir;
    }
    let [x, y, z] = dir.map(|v| v / m);
    let a = x * x;
    let b = y * y;
    let sum = a + b;
    let error = (sum - a) - b;
    let length = (sum + (z * z - error)).sqrt() * m;
    dir.map(|v| v / length)
}

// The shared column carries an opaque pair of solver words here. Preserve
// every bit of the body ID, including IDs with a float NaN bit pattern.
fn pair(a: u32, b: u32) -> f64 {
    f64::from_bits(u64::from(a) | (u64::from(b) << 32))
}

fn target(id: u32, at: Pose) -> [f64; 4] {
    let [x, y, z] = at.p.map(|p| (p as f32).to_bits());
    let [a, b, c, d] = at.q.map(|v| (v as f32).to_bits());
    [pair(id, x), pair(y, z), pair(a, b), pair(c, d)]
}

/// See KinematicTargets. A packet contains a header, bound mounts and
/// beams, local offsets or posed copies, then the resolved link poses.
fn publish(data: &mut [f64], bodies: usize, beams: usize) -> Option<()> {
    let (targets, rest) = data.split_at_mut_checked(bodies.checked_mul(4)?)?;
    let (rays, packets) = rest.split_at_mut_checked(beams.checked_mul(6)?)?;
    let mut packets: &[f64] = packets;
    let mut targets = targets.as_chunks_mut::<4>().0.iter_mut();
    let mut rays = rays.as_chunks_mut::<6>().0.iter_mut();
    while !packets.is_empty() {
        let ([local, links, mounts, emitters, scale], rest) = packets.split_first_chunk::<5>()?;
        let (mounts, rest) = rest.split_at_checked((*mounts as usize).checked_mul(4)?)?;
        let (emitters, rest) = rest.split_at_checked((*emitters as usize).checked_mul(7)?)?;
        let (params, rest) = rest.split_at_checked(*local as usize)?;
        let (poses, next) = rest.split_at_checked((*links as usize).checked_mul(7)?)?;
        let poses = poses.as_chunks::<7>().0;
        for &[link, id, kind, at] in mounts.as_chunks::<4>().0 {
            let mut pose = Pose::read(poses.get(link as usize)?);
            let local = params.get(at as usize..)?;
            match kind {
                0. => {}
                1. => pose.p = add(pose.p, apply(pose.q, vec(local.get(..3)?))),
                2. => pose = instance(pose, Pose::read(local.get(..7)?), *scale),
                _ => return None,
            }
            *targets.next()? = target(id as u32, pose);
        }
        for beam in emitters.as_chunks::<7>().0 {
            let pose = Pose::read(poses.get(beam[0] as usize)?);
            let ray = rays.next()?;
            ray[..3].copy_from_slice(&add(pose.p, apply(pose.q, vec(&beam[1..]))));
            ray[3..].copy_from_slice(&unit(apply(pose.q, vec(&beam[4..]))));
        }
        packets = next;
    }
    (targets.len() == 0 && rays.len() == 0).then_some(())
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn rig_targets(bodies: usize, beams: usize) -> bool {
    super::run(|data| publish(data, bodies, beams).is_some())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_body_order_ids_and_distinct_offset_units() {
        let mut data = vec![0.; 3 * 4 + 6];
        let id = 0xffc0_0023;
        data.extend([
            3., 1., 2., 1., 5., // header
            0., id as f64, 0., 0., // link
            0., 11., 1., 0., // mounted body
            0., 1., 0., 0., 0., 2., 0., // beam
            0., 1., 0., // mount in metres
            3., 1., 2., 0., 0., 1., 0., // link
            7., 1., 1., 0., 2., // second rig
            0., 22., 2., 0., // carrier
            2., 0., 0., 1., 0., 0., 0., // local pose in rig units
            3., 0., 0., 0., 0., 1., 0., // link
        ]);
        publish(&mut data, 3, 1).unwrap();
        let rows: Vec<_> = data[..12]
            .iter()
            .flat_map(|x| [x.to_bits() as u32, (x.to_bits() >> 32) as u32])
            .collect();
        assert_eq!([rows[0], rows[8], rows[16]], [id, 11, 22]);
        let values: Vec<_> = rows.into_iter().map(f32::from_bits).collect();
        assert_eq!(&values[1..4], &[3., 1., 2.]);
        assert_eq!(&values[9..12], &[3., 0., 2.]);
        assert_eq!(&values[17..24], &[-1., 0., 0., 0., 1., 0., 0.]);
        assert_eq!(&data[12..18], &[2., 1., 2., 0., -1., 0.]);
    }

    #[test]
    fn rejects_incomplete_packets_and_mismatched_counts() {
        assert!(publish(&mut [0.; 4], 0, 0).is_none());
        assert!(publish(&mut [0.; 4], 1, 0).is_none());
        assert!(publish(&mut [], usize::MAX, 0).is_none());
        assert!(publish(&mut [0., 0., 1., 0., 1., 0., 42., 0., 0.], 0, 0).is_none());
    }
}
