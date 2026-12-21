//! Shared conveyor bed, path, guard and part geometry calculations.
pub mod belt_path;
pub mod building;
pub mod deck_colliders;
pub mod flex_path;
pub mod guard_holes;
pub mod guard_junction;
pub mod guard_runs;
pub mod guard_walls;
pub mod lanes;
mod math;
pub mod pallet;
pub mod rig_decks;
pub mod roller_grid;
pub mod snap;
pub mod snap_features;
pub mod spatial;
pub mod structure_cuts;
pub mod sweep_path;
#[cfg(all(target_arch = "wasm32", not(feature = "embedded")))]
mod wasm;

#[cfg(test)]
mod tests {
    use crate::belt_path::*;
    use crate::guard_runs::*;
    use crate::sweep_path::*;
    use std::f64::consts::PI;

    #[test]
    fn fillet_corner_uncapped_and_capped() {
        let (inset, rad) = fillet_corner(0.5, PI / 4.0, 2.0, 2.0);
        assert!((rad - 0.5).abs() < 1e-12);
        assert!((inset - 0.5 * (PI / 8.0).tan()).abs() < 1e-12);

        let (inset_cap, rad_cap) = fillet_corner(2.0, PI / 2.0, 1.0, 2.0);
        assert!((inset_cap - 0.5).abs() < 1e-12);
        assert!((rad_cap - 0.5).abs() < 1e-12);
    }

    #[test]
    fn straight_and_zframe_belt_path() {
        let straight = build_belt_path(&[BeltSegment { length: 4.0, tilt_deg: 0.0 }], 0.1);
        assert_eq!(straight.runs.len(), 1);
        assert_eq!(straight.joints.len(), 0);
        assert!((straight.top_length - 4.0).abs() < 1e-12);
        assert!((belt_x_to_s(&straight, 2.0) - 2.0).abs() < 1e-12);

        let zframe = build_belt_path(
            &[
                BeltSegment { length: 2.0, tilt_deg: 0.0 },
                BeltSegment { length: 3.0, tilt_deg: 12.0 },
                BeltSegment { length: 2.0, tilt_deg: -12.0 },
            ],
            0.12,
        );
        assert_eq!(zframe.runs.len(), 3);
        assert_eq!(zframe.joints.len(), 2);
        let end = sample_belt_path(&zframe, zframe.top_length);
        assert!(end.y > 0.5);
        assert!(end.angle.abs() < 1e-12);

        let colliders = belt_colliders(&zframe, 0.01);
        assert_eq!(colliders.len(), 11);

        let chords = belt_guard_chords(&straight, &[], &[], true, 1);
        assert_eq!(chords.len(), 3);
        let merged = merge_collinear_chords(&chords);
        assert_eq!(merged.len(), 1);
        assert!((merged[0].len - 4.1).abs() < 1e-9);
    }

    #[test]
    fn spiral_sweep_candidates_and_stations() {
        let rows = [SweepRow {
            length: 2.0 * PI * 0.8 * 2.0,
            radius: 0.8,
            rise: 2.0,
        }];
        let frames = sweep_frames(&rows);
        assert_eq!(frames.len(), 1);
        // The centre is at (0, -0.8). Sample a quarter turn from the inlet.
        let cands = sweep_candidates_at(&frames, 0.5, 0.8, -0.8);
        assert_eq!(cands.len(), 2);
        assert!((cands[0].pose.y - 0.25).abs() < 1e-12);
        assert!((cands[1].pose.y - 1.25).abs() < 1e-12);
        let stations = sweep_stations(&frames, 10.0 * PI / 180.0);
        assert_eq!(stations.len(), 73);
    }

    #[test]
    fn guard_run_merges_butted_walls() {
        let walls = [
            WallInput {
                part_rank: 1,
                origin: [2.0, 0.5, 0.4],
                axis: [1.0, 0.0, 0.0],
                hy: 0.05,
                hz: 0.01,
                spans: vec![[-2.0, 2.0]],
            },
            WallInput {
                part_rank: 0,
                origin: [6.0, 0.5, 0.4],
                axis: [1.0, 0.0, 0.0],
                hy: 0.05,
                hz: 0.01,
                spans: vec![[-2.0, 2.0]],
            },
        ];
        let patches = merge_guard_runs(&walls);
        assert_eq!(patches.len(), 2);
        assert_eq!(patches[0].wall_index, 1);
        assert_eq!(patches[0].spans, vec![[-6.0, 2.0]]);
        assert_eq!(patches[1].wall_index, 0);
        assert!(patches[1].spans.is_empty());
    }
}
