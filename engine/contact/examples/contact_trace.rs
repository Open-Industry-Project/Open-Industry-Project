//! Compare native and Wasm f32 state for a stack, a drop, a queue and a parcel press.
use oip_contact::{Body, Factory, Piece};
use oip_contact::{Geometry, Motion, Pose, Rotation, Vector};
use std::io::{self, Read, Write};

fn main() -> io::Result<()> {
    if std::env::args().nth(1).as_deref() == Some("press") {
        return press();
    }
    let scenario = std::env::args().nth(1);
    let queue = scenario.as_deref() == Some("queue");
    let drop = scenario.as_deref() == Some("drop");
    let mut f = Factory::new(false);
    let mut add = |kind, position, half: Vector| {
        f.insert(Body {
            kind,
            pose: Pose::from_parts(position, Rotation::IDENTITY),
            layer: if kind == Motion::Fixed { 0 } else { 1 },
            mass: 1.,
            friction: 0.6,
            restitution: 0.,
            pieces: vec![Piece {
                local: Pose::IDENTITY,
                shape: Geometry::Box(half.to_array()),
                facet: 0,
            }],
        })
        .unwrap()
    };
    let (cases, tool) = if queue {
        let belts = [-2., 2.].map(|x| {
            add(
                Motion::Fixed,
                Vector::new(x, -0.05, 0.),
                Vector::new(2., 0.05, 1.),
            )
        });
        let cases = [-0.81, -0.405, 0., 0.405, 0.81].map(|x| {
            add(
                Motion::Dynamic,
                Vector::new(x, 0.205, 0.),
                Vector::splat(0.2),
            )
        });
        let tool = add(
            Motion::Kinematic,
            Vector::new(0.1, 0.25, 0.35),
            Vector::new(0.1, 0.12, 0.05),
        );
        for (i, b) in belts.into_iter().enumerate() {
            f.register_deck(b, i as u32, 1);
            let drive = &mut f.reserve_drives(2)[i];
            drive[1] = if i == 0 { 0.6 } else { -0.6 };
            drive[8] = 1.;
            drive[10] = 1.;
        }
        (cases.to_vec(), Some(tool))
    } else {
        let belt = add(Motion::Fixed, -Vector::Y * 0.05, Vector::new(4., 0.05, 1.));
        let centers = if drop {
            [Vector::new(-2.4, 0.2, 0.), Vector::new(3.25, 0.2, 0.)]
        } else {
            [Vector::Y * 0.4, Vector::new(0.1, 0.83, 0.)]
        };
        let cases = centers.map(|p| add(Motion::Dynamic, p, Vector::splat(0.2)));
        f.register_deck(belt, 0, 1);
        (cases.to_vec(), None)
    };
    let out = io::stdout();
    let mut writer = io::BufWriter::new(out.lock());
    for tick in 0..360 {
        if let Some(tool) = tool {
            if tick == 180 {
                f.reserve_drives(2)[1][1] = 0.6;
            }
            if tick == 210 {
                f.move_link(tool, Pose::translation(0.1, 0.25, 0.22));
            }
        } else {
            let drive = &mut f.reserve_drives(1)[0];
            drive[1] = if tick < 180 { 1. } else { -1. };
            drive[8] = 1.;
        }
        f.step(1. / 120.);
        for &id in &cases {
            let b = f.state(id).unwrap();
            for value in b
                .position
                .into_iter()
                .chain(b.rotation)
                .chain(b.linear)
                .chain(b.angular)
            {
                writer.write_all(&value.to_le_bytes())?;
            }
        }
    }
    writer.flush()
}

fn press() -> io::Result<()> {
    // The browser and the native run receive the same authored mesh.
    let mut data = Vec::new();
    io::stdin().read_to_end(&mut data)?;
    let mut words = data
        .as_chunks::<4>()
        .0
        .iter()
        .copied()
        .map(u32::from_le_bytes);
    let n = words.next().unwrap() as usize;
    let vertices = (0..n)
        .map(|_| {
            Vector::from_array(std::array::from_fn(|_| {
                f32::from_bits(words.next().unwrap())
            }))
        })
        .collect();
    let triangles = (0..words.next().unwrap())
        .map(|_| std::array::from_fn(|_| words.next().unwrap()))
        .collect();
    let mut f = Factory::new(false);
    let block = |kind, y, half| Body {
        kind,
        pose: Pose::translation(0., y, 0.),
        layer: if kind == Motion::Fixed { 0 } else { 1 },
        mass: 0.,
        friction: 0.3,
        restitution: 0.,
        pieces: vec![Piece {
            local: Pose::IDENTITY,
            shape: Geometry::Box(half),
            facet: 0,
        }],
    };
    f.insert(block(Motion::Fixed, -0.05, [4., 0.05, 4.]))
        .unwrap();
    let bag = f
        .insert_parcel(oip_contact::Parcel {
            pose: Pose::translation(0., 0.25, 0.),
            velocity: Vector::ZERO,
            spin: Vector::ZERO,
            mass: 2.,
            friction: 0.2,
            layer: 1,
            radius: 0.003,
            vertices,
            triangles,
        })
        .unwrap();
    let plate = f
        .insert(block(Motion::Kinematic, 0.5, [0.5, 0.08, 0.5]))
        .unwrap();
    let mut writer = io::BufWriter::new(io::stdout().lock());
    let mut mesh = vec![0.; 3 * n];
    for y in words.map(f32::from_bits) {
        f.move_link(plate, Pose::translation(0., y, 0.));
        f.step(1. / 120.);
        assert!(f.parcel_vertices(bag, false, &mut mesh));
        for value in &mesh {
            writer.write_all(&value.to_le_bytes())?;
        }
    }
    writer.flush()
}
