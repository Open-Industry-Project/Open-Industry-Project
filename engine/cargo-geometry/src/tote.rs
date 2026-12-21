//! A stacking tote has a recessed foot, a floor and four walls. The inside
//! of the rim determines the wall thickness for contacts and sensing.
type Vec3 = [f64; 3];

fn span(x: [f64; 2], y: [f64; 2], z: [f64; 2]) -> (Vec3, Vec3) {
    let limits = [x, y, z];
    (
        limits.map(|[a, b]| (a + b) / 2.),
        limits.map(|[a, b]| (b - a) / 2.),
    )
}

pub fn tote_boxes([x, y, z]: Vec3) -> [(Vec3, Vec3); 6] {
    let rim = 0.012 + 0.005 + 0.004;
    let foot = rim + 0.003;
    let ledge = -y + 0.015;
    [
        span([-x + foot, x - foot], [-y, ledge], [-z + foot, z - foot]),
        span(
            [-x + rim / 2., x - rim / 2.],
            [ledge, ledge + 0.008],
            [-z + rim / 2., z - rim / 2.],
        ),
        span([-x, x], [ledge, y], [z - rim, z]),
        span([-x, x], [ledge, y], [-z, -z + rim]),
        span([x - rim, x], [ledge, y], [-z + rim, z - rim]),
        span([-x, -x + rim], [ledge, y], [-z + rim, z - rim]),
    ]
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn tote_collider(x: f64, y: f64, z: f64) {
    super::run(|d| {
        for (row, (center, half)) in d
            .as_chunks_mut::<6>()
            .0
            .iter_mut()
            .zip(tote_boxes([x, y, z]))
        {
            row[..3].copy_from_slice(&center);
            row[3..].copy_from_slice(&half);
        }
    });
}
