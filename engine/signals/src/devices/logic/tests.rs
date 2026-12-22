use super::*;

#[test]
fn rejects_invalid_operands_before_scanning() {
    let mut plan = Plan::default();
    plan.component_bind(0, LOGIC, false, 0., 0., 0., 0.);
    for bad in [
        [0., 0., 8., 0., 0.],
        [2., 0., 1., 0., 0.],
        [17., 0., 0., 0., 0.],
        [21., 8., 0., 0., 0.],
        [22., 1., 0., 0., 0.],
        [27., 0., 0., 0., 1.],
        [28., 0., 1., 0., 0.],
        [29., 1., 0., 0., 0.],
        [30., 0., 0., 1., 0.],
        [31., 0., 0., 0., 0.],
        [38., 0., 1., 0., 0.],
        [39., 0., 0., 1., 0.],
    ] {
        let mut code = vec![0., 1., 0.];
        code.extend(bad);
        assert!(!plan.bind_logic(0, &code, 1, 1));
    }
}

#[test]
fn unary_math_matches_the_motion_kernel_and_keeps_results_finite() {
    let run = |op, x| {
        let mut logic =
            Logic::compile(&[0., 1., x, op, 0., 0., 0., 0., 21., 0., 0., 0., 0.], 0, 1).unwrap();
        assert_eq!(logic.step(0.01), SELECTED);
        logic.io[0]
    };
    assert_eq!(run(28., -1.), 0.);
    assert_eq!(run(28., 0.25), 0.5);
    assert_eq!(run(29., -0.).to_bits(), (-0_f64).to_bits());
    assert_eq!(run(29., 1e300).to_bits(), 0xbfea2c16b010e385);
    assert_eq!(run(30., std::f64::consts::PI), -1.);
    assert_eq!(run(38., -1.25), -2.);
    // Both operands are the same register, so the direction is 45 degrees.
    assert_eq!(run(39., 2.), std::f64::consts::FRAC_PI_4);
}

#[test]
fn resumes_a_delay_from_a_recycled_row() {
    let bind = |index: usize| {
        let mut plan = Plan::default();
        plan.component_bind(index, LOGIC, false, 0., 0., 0., 0.);
        let code = [
            1., 4., 0., 1., 0.25, 0., 19., 3., 1., 0., 2., 21., 0., 3., 0., 0.,
        ];
        assert!(plan.bind_logic(index, &code, 0, 1));
        plan
    };
    let mut first = bind(4);
    let mut d = [0.; 10];
    d[0] = 4.;
    d[1] = 1.;
    assert!(first.execute(&mut d, 1, 0.1));
    assert_eq!(d[1] as u32, SELECTED | AGAIN);
    let mut next = bind(0);
    assert!(next.load_image(&first.save_image(&[4.], 1)));
    d[0] = 0.;
    assert!(next.execute(&mut d, 1, 0.1));
    assert_eq!(next.logic_outputs(0).unwrap()[0], 0.);
    assert!(next.execute(&mut d, 1, 0.1));
    assert_eq!(next.logic_outputs(0).unwrap()[0], 1.);
    assert_eq!(d[1] as u32, SELECTED);
}

fn image(fields: usize, count: usize, body: &[[usize; 5]]) -> Vec<f64> {
    let mut data = vec![0.; 2 + count];
    data[0] = fields as f64;
    data[1] = count as f64;
    data.extend(body.iter().flatten().map(|x| *x as f64));
    data
}

#[test]
fn a_prepared_image_restarts_after_the_last_run_is_dropped() {
    let code = [4., 2., 0., 1., 0., 20., 0., 2., 0., 0., 21., 0., 0., 0., 0.];
    let image = LogicImage::new(1, Box::new([10., 1., 0.]), &code, 0, 1).unwrap();
    for _ in 0..2 {
        let mut plan = Plan::default();
        plan.component_bind(0, LOGIC, false, 0., 0., 0., 0.);
        assert!(plan.bind_image(0, &image));
        assert!(Arc::ptr_eq(
            &plan.rows[0].logic.as_ref().unwrap().program,
            &image.program
        ));
        assert_eq!(plan.logic_step(0, 0.01), Some(SELECTED | AGAIN));
        assert_eq!(plan.logic_outputs(0).unwrap(), &[11.]);
        let edit = plan.prepare_logic(0, &[0., 5., 0.], &code).unwrap();
        plan.install_logic(0, edit);
        assert_eq!(plan.logic_step(0, 0.01), Some(SELECTED | AGAIN));
        assert_eq!(plan.logic_outputs(0).unwrap(), &[16.]);
    }
    assert_eq!(&*image.registers, &[10., 1., 0.]);
}

#[test]
fn retained_real_wakes_once_when_only_the_sign_bit_changes() {
    for (n, store) in [(1, [20, 0, 1, 0, 0]), (3, [36, 0, 3, 3, 0])] {
        let data = image(n, 2 * n, &[[34, n, 0, n, 0], [35, 0, 0, n, 0], store]);
        let mut logic = Logic::compile(&data, n, n).unwrap();
        for value in [-0.0_f64, 0.0] {
            logic.io[n - 1] = value;
            assert_eq!(logic.step(0.01), SELECTED | AGAIN);
            assert_ne!(logic.io[n * 2 - 1].to_bits(), value.to_bits());
            assert_eq!(logic.step(0.01), SELECTED);
            assert_eq!(logic.io[n * 2 - 1].to_bits(), value.to_bits());
        }
    }
}

#[test]
fn a_shared_program_uses_private_state_and_wide_io() {
    // Each channel computes the next accumulator from its own previous value.
    let n = 10_000;
    let i = n * 3;
    let data = image(
        n,
        i + 4,
        &[
            [34, n, 0, n, 0],
            [33, i, 0, n, 4],
            [31, i + 1, 0, i, n],
            [31, i + 2, n, i, n],
            [4, i + 3, i + 1, i + 2, 0],
            [32, n * 2, i, i + 3, n],
            [36, 0, n * 2, n, 0],
            [35, 0, 0, n, 0],
        ],
    );
    let mut plan = Plan::default();
    for index in 0..2 {
        plan.component_bind(index, LOGIC, false, 0., 0., 0., 0.);
        assert!(plan.bind_logic(index, &data, n, n));
    }
    let program = |i: usize| plan.rows[i].logic.as_ref().unwrap().program.clone();
    assert!(Arc::ptr_eq(&program(0), &program(1)));
    for (i, slot) in plan.logic_inputs(0).unwrap().iter_mut().enumerate() {
        *slot = i as f64;
    }
    plan.logic_inputs(1).unwrap()[n - 1] = -17.;
    assert_eq!(plan.logic_step(0, 0.1), Some(SELECTED | AGAIN));
    let saved = plan.save_image(&[0., 1.], 2);
    assert_eq!(plan.logic_step(0, 0.1), Some(SELECTED | AGAIN));
    assert_eq!(plan.logic_step(1, 0.1), Some(SELECTED | AGAIN));
    assert_eq!(plan.logic_outputs(1).unwrap()[n - 1], -17.);
    for (i, &v) in plan.logic_outputs(0).unwrap().iter().enumerate() {
        assert_eq!(v, (i * 2) as f64);
    }
    assert!(plan.load_image(&saved));
    plan.logic_inputs(0).unwrap().fill(0.);
    assert_eq!(plan.logic_step(0, 0.1), Some(SELECTED));
    assert_eq!(plan.logic_outputs(0).unwrap()[n - 1], (n - 1) as f64);
}

#[test]
fn validation_checks_ranges_loop_nesting_and_expanded_work() {
    let bad: &[&[[usize; 5]]] = &[
        &[[31, 0, 2, 0, 2]],
        &[[32, 0, 0, 0, 0]],
        &[[32, 0, 0, 5, 1]],
        &[[33, 0, 0, 2, 1]],
        &[[33, 0, 6, 1, 0]],
        &[[33, 1, 0, 1, 1], [33, 1, 0, 2, 1], [2, 0, 0, 0, 0]],
        &[
            [33, 0, 0, 1_000_000, 2],
            [33, 1, 0, 1_000_000, 1],
            [2, 0, 0, 0, 0],
        ],
        &[[34, 0, 1, 3, 1]],
        &[[34, 0, 0, 1, 3]],
        &[[35, 1, 0, 3, 0]],
        &[[36, 0, 2, 2, 0]],
        &[[37, 1, 0, 1_000_000, 4]],
    ];
    for body in bad {
        assert!(
            Logic::compile(&image(1, 3, body), 3, 3).is_none(),
            "{body:?}"
        );
    }
    let nested = (0..9)
        .rev()
        .map(|len| [33, 0, 0, 1, len])
        .collect::<Vec<_>>();
    assert!(Logic::compile(&image(0, 1, &nested), 0, 0).is_none());
    assert!(Logic::compile(&image(0, 1, &[[0, 0, 0, 0, 0]]), SLOTS + 1, 0).is_none());
}

#[test]
fn indexed_access_checks_offsets_and_preserves_the_driven_bit() {
    let data = image(
        0,
        14,
        &[
            [34, 0, 0, 4, 0],
            [34, 4, 0, 4, 1],
            [34, 8, 0, 4, 2],
            [0, 12, 4, 0, 0],
            [37, 12, 12, 2, 2],
            [31, 13, 0, 12, 4],
            [32, 4, 12, 13, 4],
            [35, 0, 4, 8, 0],
            [21, 8, 13, 0, 0],
        ],
    );
    let mut logic = Logic::compile(&data, 5, 9).unwrap();
    logic.io[..4].copy_from_slice(&[10., 0., 7., f64::NAN]);
    for (index, expected) in [(1., 7.), (-1., 0.), (0.5, 0.), (2., 0.), (1e15, 0.)] {
        logic.io[4] = index;
        logic.step(0.1);
        let middle = if expected > 0. { 7. } else { 1. };
        assert_eq!(
            &logic.io[5..],
            &[1., 0., middle, 0., 1., 1., 1., 0., expected]
        );
    }
}

#[test]
fn high_registers_and_ports_never_wrap_to_u16() {
    let data = image(
        0,
        70_001,
        &[[0, 70_000, 70_000, 0, 0], [21, 70_000, 70_000, 0, 0]],
    );
    let mut logic = Logic::compile(&data, 70_001, 70_001).unwrap();
    logic.io[70_000] = 7.;
    assert_eq!(logic.step(0.1), SELECTED);
    assert_eq!(logic.io[140_001], 7.);
}

#[test]
fn bulk_loops_match_element_execution_including_final_temporaries() {
    let check = |body: &[Instruction], expect: bool| {
        let mut scalar: Vec<_> = (0..128)
            .map(|i| if i % 2 == 0 { i as f64 } else { 0. })
            .collect();
        let mut bulk = scalar.clone();
        for i in 2..28 {
            scalar[120] = i as f64;
            assert!(!scan(body, &mut scalar, &[], &mut [], 0.1));
        }
        let selected = vector::batch(&mut bulk, 120, 2..28, body);
        assert_eq!(selected, expect);
        if selected {
            assert_eq!(bulk, scalar)
        }
    };
    check(&[[32, 40, 120, 12, 32]], true);
    check(&[[31, 121, 1, 120, 32], [32, 40, 120, 121, 32]], true);
    check(
        &[
            [31, 121, 1, 120, 32],
            [3, 122, 121, 0, 0],
            [32, 40, 120, 122, 32],
        ],
        true,
    );
    check(
        &[
            [37, 123, 120, 32, 2],
            [31, 121, 1, 120, 32],
            [32, 40, 123, 121, 64],
        ],
        true,
    );
    check(
        &[
            [37, 123, 120, 32, 2],
            [31, 121, 40, 123, 64],
            [32, 1, 120, 121, 32],
        ],
        true,
    );
    check(&[[31, 121, 1, 120, 32], [32, 2, 120, 121, 32]], false);
    check(&[[31, 11, 1, 120, 32], [32, 40, 120, 11, 32]], false);
    check(&[[32, 40, 120, 120, 32]], false);
    check(&[[32, 40, 120, 12, 20]], false);
    check(
        &[
            [31, 121, 1, 120, 32],
            [3, 120, 121, 0, 0],
            [32, 40, 120, 120, 32],
        ],
        false,
    );
}
