//! Render templates, contacts and component handles have different lifetimes.
//! Inputs describe one edit. The host keeps the packages and mesh buffers.

const TEMPLATE: i32 = 1;
const BODIES: i32 = 2;
const CHECK_LINKS: i32 = 4;

pub(super) fn package(data: &[f64]) -> i32 {
    let Ok(flags) = <&[f64; 9]>::try_from(data) else {
        return -1;
    };
    let [
        source,
        metadata,
        rigs,
        cargo,
        unit,
        scripts,
        same_mesh,
        same_drawing,
        same_geometry,
    ] = flags.map(|x| x == 1.);
    if !rigs || cargo || unit || !metadata || !same_drawing {
        return 0;
    }
    if same_geometry && source && same_mesh {
        return TEMPLATE | BODIES;
    }
    // A named drawing can supply walls. Only compiled draw programs are visual.
    if !scripts {
        return 0;
    }
    if same_geometry { BODIES } else { CHECK_LINKS }
}

const FINISH: u32 = 1;
const SHAPE: u32 = 2;
const SCRIPTED: u32 = 1;
const SURFACES: u32 = 2;
const NO_COLLISION: u32 = 4;

pub(super) fn links(data: &[f64]) -> i32 {
    let Some((&same_rig, changes)) = data.split_first() else {
        return -1;
    };
    let (links, rest) = changes.as_chunks::<3>();
    if !rest.is_empty() {
        return -1;
    }
    if same_rig != 1. {
        return 0;
    }
    for &[fields, roles, bounds] in links {
        if fields == f64::from(FINISH) {
            continue;
        }
        // A surface with another role, a dependent child or a joint may change
        // simulation behavior even when its local bounds are unchanged.
        if fields != f64::from(SHAPE) && fields != f64::from(SHAPE | FINISH) {
            return 0;
        }
        if roles != f64::from(SCRIPTED | SURFACES | NO_COLLISION) || bounds != 1. {
            return 0;
        }
    }
    1
}

const COMPILED: i32 = 1;
const PASSIVE: i32 = 2;

/// Wiring and drive ramp edits can reuse a rig when its geometry ignores the field.
pub fn retains_placement(tag: bool, ramp: bool, referenced: bool) -> bool {
    (tag || ramp) && !referenced
}

pub(super) fn placement(data: &[f64]) -> i32 {
    let Some((facts, edits)) = data.split_first_chunk::<15>() else {
        return -1;
    };
    let &[
        package,
        neighbours,
        position,
        rotation,
        copied_decks,
        unit,
        cargo,
        compiled,
        passive,
        scripts,
        geometry,
        rigs,
        owner,
        revision,
        walls,
    ] = facts;
    if package != 1.
        || neighbours != 1.
        || position != 1.
        || rotation != 1.
        || copied_decks != 0.
        || cargo != 0.
        || unit != 0.
    {
        return 0;
    }
    match geometry {
        1. if rigs == 1. && owner == 1. => (),
        // A drawn conveyor with host-built walls may keep its deck on wiring edits.
        2. if rigs == 0. && revision == 1. && matches!(walls, 1. | 2. | 3. | 4.) => (),
        _ => return 0,
    }
    let (changes, rest) = edits.as_chunks::<3>();
    if !rest.is_empty() {
        return -1;
    }
    for &[kind, name, referenced] in changes {
        let tag = kind == 1.;
        let ramp = kind == 2. && matches!(name, 1. | 2.);
        if !retains_placement(tag, ramp, referenced != 0.) {
            return 0;
        }
    }
    if compiled == 1. {
        COMPILED
    } else if geometry == 1. && passive == 1. && scripts == 1. {
        PASSIVE
    } else {
        0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn distinguishes_a_logic_edit_a_visual_edit_and_a_drawing_family_change() {
        let mut edit = [1., 1., 1., 0., 0., 1., 1., 1., 1.];
        assert_eq!(package(&edit), TEMPLATE | BODIES);
        edit[6] = 0.;
        assert_eq!(package(&edit), BODIES);
        edit[8] = 0.;
        assert_eq!(package(&edit), CHECK_LINKS);
        edit[7] = 0.;
        assert_eq!(package(&edit), 0);
        edit[7] = 1.;
        edit[5] = 0.;
        assert_eq!(package(&edit), 0);
    }

    #[test]
    fn only_a_visual_leaf_can_change_shape() {
        assert_eq!(links(&[1., 1., 0., 0., 3., 7., 1.]), 1);
        for roles in [3., 5., 6., 15., 23., 39.] {
            assert_eq!(links(&[1., 2., roles, 1.]), 0);
        }
        assert_eq!(links(&[1., 2., 7., 0.]), 0);
        assert_eq!(links(&[1., 4., 7., 1.]), 0);
        assert_eq!(links(&[0.]), 0);
        assert_eq!(links(&[1., 1.]), -1);
    }

    #[test]
    fn preserves_motion_only_for_parameters_outside_geometry() {
        let mut rig = vec![1., 1., 1., 1., 0., 0., 0., 1., 0., 1., 1., 1., 1., 0., 0.];
        rig.extend([1., 0., 0., 2., 2., 0.]);
        assert_eq!(placement(&rig), COMPILED);
        rig[20] = 1.;
        assert_eq!(placement(&rig), 0);
        rig[20] = 0.;
        rig[19] = 0.;
        assert_eq!(placement(&rig), 0);
        rig.truncate(15);
        rig[7] = 0.;
        rig[8] = 1.;
        assert_eq!(placement(&rig), PASSIVE);
        rig[9] = 0.;
        assert_eq!(placement(&rig), 0);
    }
}
