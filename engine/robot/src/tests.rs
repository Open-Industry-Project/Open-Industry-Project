use super::ik::*;
use super::math::*;
use super::path::*;

// The fixture is a single linear guide. Its end moves by the commanded
// distance and an optional fixture offset selected by the seed.
fn guide() -> Arm {
    Arm {
        joints: vec![Joint {
            link: 0,
            axis: X,
            turn: false,
            min: 0.,
            max: 1.,
        }],
        scale: 1.,
        end: 0,
        poses: vec![Pose::default()],
        forward: |seed, values, poses| {
            poses[0] = Pose {
                pos: [values[0], seed as f64, 0.],
                q: [0., 0., 0., 1.],
            };
        },
    }
}

fn goal(target: V) -> Goal {
    Goal {
        target,
        approach: None,
        face: None,
        tolerance: [1e-4, 1e-4],
    }
}

#[test]
fn ik_reports_residual_at_limit() {
    let mut arm = guide();
    let s = arm.solve(goal([1.25, 0., 0.]), vec![0.], 0);
    assert_eq!(s.values, [1.]);
    assert_eq!(s.miss, 0.25);
    assert!(!s.reached());
}

#[test]
fn each_seed_keeps_its_other_joints() {
    let mut arm = guide();
    let s = arm.search(goal([0.5, 1., 0.]), &[0., 0.], 2);
    assert_eq!(s.seed, 1);
    assert!(s.reached());
}

#[test]
fn line_uses_millimetres_and_preserves_the_taught_end() {
    let mut arm = guide();
    let Ok(line) = arm.line(goal([0.; 3]), &[0.], &[100.]) else {
        panic!("reachable path")
    };
    assert_eq!(line.length, 100.);
    assert_eq!(line.rows.len(), 21);
    assert_eq!(line.rows[20], 100.);
    let mut point = [0.];
    row_at(&line.rows, 0.525, &mut point);
    assert!((point[0] - 52.5).abs() < 1e-8);
    assert!((line.rate[0] - 1.).abs() < 1e-8);
}

#[test]
fn line_fails_when_the_grip_is_missing() {
    let mut arm = guide();
    arm.end = 1;
    assert!(matches!(
        arm.line(goal([0.; 3]), &[0.], &[100.]),
        Err(Failure::Missing)
    ));
}
