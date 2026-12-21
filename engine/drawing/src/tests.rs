use crate::{Command, Op, build, exact, mesh::Error, normals, shape};

const EMIT: [u32; 5] = [Op::Emit as u32, 0, 0, 0, 0];
const POSITION: [u32; 5] = [Command::Vertex as u32, 3, 0, 1, 2];

fn emit(record: usize, mesh: u32) -> [u32; 5] {
    [Op::Emit as u32, record as u32, mesh, 0, 0]
}

fn run(
    state: &mut [f64],
    code: &[u32],
    commands: &[u32],
    grid: &[f64],
    emit: impl FnMut(Command, f64, &[f64], &mut u32) -> Result<(), Error>,
) -> Result<(), Error> {
    crate::run(&mut 0, state, code, commands, grid, emit)
}

/// Draw one command on a mesh.
fn draw(kind: Command, values: &[f64]) -> Vec<f64> {
    let mut commands = vec![kind as u32, values.len() as u32];
    commands.extend(1..=values.len() as u32);
    let mut state = [&[0.; 4], values].concat();
    build(&mut state, &emit(0, 0), &commands, &[], &[0])
}

#[test]
fn transformed_bounds_match_the_union_of_transformed_corners() {
    let mut rows = Vec::new();
    let mut expected = [&[0.][..], &[f64::INFINITY; 3], &[f64::NEG_INFINITY; 3]].concat();
    for i in 0..70 {
        let t = (i - 35) as f64 / 11.;
        let y = t * 1e8;
        let row = [
            t, 0., -1.2, 0., 4.5, t, 0., 0., -1., 0., t, 0., -7., y, 5., 1., -0.1, -2., -3., 1.,
            4., 0.05,
        ];
        for corner in 0..8 {
            let [x, y, z] = [0, 1, 2].map(|axis| row[16 + axis + 3 * ((corner >> axis) & 1)]);
            for k in 0..3 {
                let p = row[k] * x + row[k + 4] * y + row[k + 8] * z + row[k + 12];
                expected[1 + k] = expected[1 + k].min(p);
                expected[4 + k] = expected[4 + k].max(p);
            }
        }
        rows.extend(row);
        assert_eq!(shape(20, &rows), expected);
    }
    assert_eq!(shape(20, &[]), [-1.]);
    assert_eq!(shape(20, &rows[1..]), [-1.]);
    rows[17] = f64::NAN;
    assert_eq!(shape(20, &rows), [-1.]);
    rows[17] = f64::MAX;
    assert_eq!(shape(20, &rows), [-1.]);
}

#[test]
fn words_decode_to_the_instruction_they_number() {
    for (word, op) in [
        (2, Op::Copy),
        (43, Op::Emit),
        (45, Op::Unless),
        (48, Op::Store),
    ] {
        assert_eq!(Op::decode(word), Some(op));
        assert_eq!(op as u32, word);
    }
    assert_eq!(Op::decode(49), None);
    assert_eq!(Command::decode(12), Some(Command::End));
    assert_eq!(Command::decode(13), None);
}

#[test]
fn emit_samples_registers_before_the_next_instruction() {
    let mut state = [0., 0., 0., 3., 4., 5.];
    let code = [EMIT, [Op::Add as u32, 1, 1, 2, 0], EMIT].concat();
    let mut output = Vec::new();
    run(&mut state, &code, &POSITION, &[], |kind, mesh, args, _| {
        assert_eq!((kind, mesh), (Command::Vertex, 3.));
        output.extend_from_slice(args);
        Ok(())
    })
    .unwrap();
    assert_eq!(output, [3., 4., 5., 3., 9., 5.]);
}

fn discard(_: Command, _: f64, _: &[f64], _: &mut u32) -> Result<(), Error> {
    Ok(())
}

#[test]
fn jumping_to_the_first_instruction_cannot_reset_the_budget() {
    let code = [Op::Jump as u32, 0, 0, 0, 0];
    assert_eq!(
        run(&mut [0.; 3], &code, &[], &[], discard),
        Err(Error::Steps)
    );
}

#[test]
fn conditional_can_skip_invalid_output_and_jump_to_the_end() {
    let code = [[Op::Unless as u32, 10, 0, 0, 0], EMIT].concat();
    let mut state = [0., 0., 0., 0., f64::MAX, 3.];
    assert_eq!(run(&mut state, &code, &POSITION, &[], discard), Ok(()));
    state[3] = 1.;
    assert_eq!(
        run(&mut state, &code, &POSITION, &[], discard),
        Err(Error::Coordinate)
    );
}

#[test]
fn rejects_bad_regions_opcodes_and_operands() {
    let mut state = [0.; 6];
    for instruction in [
        [Op::Jump as u32, 1, 0, 0, 0],
        [Op::Jump as u32, 10, 0, 0, 0],
        [Op::Copy as u32, 3, 0, 0, 0],
        [Op::Copy as u32, 1, 3, 0, 0],
        [Op::Load as u32, 0, 3, 0, 0],
        [Op::Store as u32, 3, 0, 0, 0],
        [Op::Input as u32, 0, 0, 0, 0],
        emit(4, 0),
        emit(6, 0),
        emit(0, 3),
        [u32::MAX, 0, 0, 0, 0],
    ] {
        assert_eq!(
            run(&mut state, &instruction, &POSITION, &[], discard),
            Err(Error::Invalid)
        );
    }
    assert_eq!(
        run(&mut state[..2], &EMIT, &POSITION, &[], discard),
        Err(Error::Invalid)
    );
    assert_eq!(
        run(&mut state, &EMIT[..4], &POSITION, &[], discard),
        Err(Error::Invalid)
    );
    assert_eq!(
        run(&mut state, &EMIT, &POSITION[..4], &[], discard),
        Err(Error::Invalid)
    );
    assert_eq!(
        run(&mut state, &EMIT, &POSITION, &[0.], discard),
        Err(Error::Invalid)
    );
    assert_eq!(build(&mut state, &EMIT, &[13, 0], &[], &[0]), [-1., 0.]);
    assert_eq!(
        build(&mut state, &EMIT, &POSITION, &[], &[0; 65]),
        [-1., 0.]
    );
}

#[test]
fn an_index_outside_an_array_reads_zero_and_cannot_write() {
    const WIDTH: u32 = 2;
    // Registers: index, offset, result, then three pairs.
    let element = [Op::Element as u32, 1, 0, 3, WIDTH];
    let load = [Op::Load as u32, 2, 4, 1, 0];
    let store = [Op::Store as u32, 4, 1, 0, 0];
    let read = |index: f64| {
        let mut state = [0., 0., 0., index, 0., 0., 10., 11., 20., 21., 30., 31.];
        run(&mut state, &[element, load].concat(), &[], &[], discard).unwrap();
        state[5]
    };
    assert_eq!([0., 1., 2.].map(read), [11., 21., 31.]);
    assert_eq!([-1., 3., 0.5, 1e300].map(read), [0.; 4]);

    let write = |index: f64| {
        let mut state = [0., 0., 0., index, 0., 0., 10., 11., 20., 21., 30., 31.];
        run(&mut state, &[element, store].concat(), &[], &[], discard).map(|_| state[9])
    };
    assert_eq!(write(1.), Ok(1.));
    for outside in [-1., 3., 0.5] {
        assert_eq!(write(outside), Err(Error::Element));
    }
}

#[test]
fn only_complete_drawings_are_returned() {
    let mut state = [0., 0., 0., 1., 2., 3., 0.];
    let commands = [
        &[Command::Box as u32, 6, 0, 1, 2, 0, 1, 2][..],
        &[Command::Instance as u32, 3, 0, 1, 2],
        &[Command::Triangle as u32, 3, 0, 1, 2],
    ]
    .concat();
    let code = [emit(0, 3), emit(8, 3)].concat();
    let output = build(&mut state, &code, &commands, &[], &[1, 2]);
    assert_eq!(&output[..4], &[0., 24., 36., 1.]);
    let meshes = crate::positions(&mut state, &code, &commands, &[1, 2]).unwrap();
    assert_eq!(meshes.len(), 2);
    assert_eq!(meshes[0], output[4..4 + 24 * 3]);
    assert!(meshes[1].is_empty());
    let hidden = crate::positions(&mut state, &emit(0, 3), &commands, &[3]).unwrap();
    assert!(hidden[0].is_empty());
    assert_eq!(&output[output.len() - 7..], &[3., 1., 2., 3., 0., 0., 0.]);
    let code = [emit(0, 3), emit(13, 3)].concat();
    assert!(crate::positions(&mut state, &code, &commands, &[1, 2]).is_err());
    assert_eq!(
        build(&mut state, &code, &commands, &[], &[1, 2]),
        [-13., 1.]
    );
}

#[test]
fn an_error_ends_with_its_instruction_or_mesh() {
    // A box, a triangle of three points on a line, and a vertex without a face.
    let commands = [
        &[Command::Box as u32, 6, 1, 1, 1, 0, 0, 0][..],
        &[Command::Triangle as u32, 9, 0, 0, 0, 1, 1, 1, 2, 2, 2],
        &[Command::Vertex as u32, 3, 0, 0, 0],
    ]
    .concat();
    let draw = |code: &[[u32; 5]], flags: &[u32]| {
        let mut state = [0., 0., 0., 0., 1., 2.];
        build(&mut state, &code.concat(), &commands, &[], flags)
    };
    assert_eq!(draw(&[emit(0, 0), emit(8, 0)], &[0]), [-16., 1.]);
    assert_eq!(draw(&[emit(0, 0)], &[0, 2, 0]), [-14., 3.]);
    assert_eq!(draw(&[emit(0, 0), emit(19, 1)], &[0, 0]), [-15., 3.]);
}

#[test]
fn a_solid_draws_without_its_collapsed_triangles() {
    // A bevel of half the size, with all edges cut or a square side -X or +Y.
    for x in [1., 2.] {
        for square in [0., 1., 8.] {
            let output = draw(Command::BevelBox, &[x, 1., 1., 0., 0., 0., 0.5, square]);
            assert_eq!(output[0], 0., "{x} {square}");
        }
    }
    // The two bends of an S meet.
    let section = [0.02, 0., -0.01, 0.017, -0.01, -0.017];
    for rise in [0.11, 0.2, 0.24, 0.5] {
        let path = [0., 0., 0., 1., 0., 0., 1., rise, 0., 2., rise, 0.];
        let values = [&[11., 3., 1., 1., 0.], &section[..], &[0.5, 6.], &path].concat();
        assert_eq!(draw(Command::Sweep, &values)[0], 0., "{rise}");
    }
    // The bevel of a plate is half its width.
    let outline = [4., 0., 0., 0.05, 0., 0.05, 1., 0., 1.];
    let values = [&[0., 0., 2., 0.025, 0.], &outline[..]].concat();
    assert_eq!(draw(Command::Extrude, &values)[0], 0.);
    // A solid of which nothing is left is a mistake, and so is a face without an area.
    let line = [1., 0., 0., 1., 1., 0., 1., 2., 0.];
    assert_eq!(draw(Command::Triangle, &line), [-16., 0.]);
    assert_eq!(
        draw(Command::Box, &[1e-200, 1e-200, 1e-200, 0., 0., 0.]),
        [-16., 0.]
    );
}

#[test]
fn a_solid_costs_steps_even_if_none_of_it_shows() {
    // Draw it 200,000 times, in four million steps at most.
    let repeat = |kind: Command, values: &[f64]| {
        let mut commands = vec![kind as u32, values.len() as u32];
        commands.extend(4..4 + values.len() as u32);
        let mut state = [&[0., 0., 0., 0., 0., 200_000., 1.], values].concat();
        let code = [
            [Op::Lt as u32, 3, 1, 2, 0],
            [Op::Unless as u32, 25, 3, 0, 0],
            emit(0, 0),
            [Op::Add as u32, 1, 1, 3, 0],
            [Op::Jump as u32, 0, 0, 0, 0],
        ];
        build(&mut state, code.as_flattened(), &commands, &[], &[2])[0]
    };
    let lathe = |start: f64| [1., 3., 0., start, 0., 0., 0., 1e-13, 0., 1e-13, 1.];
    assert_eq!(repeat(Command::Lathe, &lathe(0.)), 0.);
    assert_eq!(repeat(Command::Lathe, &lathe(1e7)), -2.);
    let speck = [1e-7, 1e-7, 1e-7, 0., 0., 0., 0., 0.];
    assert_eq!(repeat(Command::BevelBox, &speck), -2.);
}

#[test]
fn a_plate_refuses_a_corner_that_is_not_a_number() {
    let mut data = vec![2., 0., 0.01, 0., 0., 4., 0., 0., 10., 0., 10., 1., 0., 1.];
    for i in 1..=21 {
        let x = if i % 3 == 2 {
            f64::NAN
        } else {
            0.2 * f64::from(i)
        };
        data.extend([4., x, 0.4, x + 0.1, 0.4, x + 0.1, 0.6, x, 0.6]);
    }
    assert_eq!(shape(9, &data), [-3.]);
}

#[test]
fn a_register_selects_the_mesh_and_must_name_one() {
    let commands = [Command::Box as u32, 6, 0, 0, 0, 1, 1, 1];
    for (mesh, expected) in [
        (0., &[0., 24., 36., 0.][..]),
        (1., &[0., 0., 0., 0., 24., 36., 0.]),
        (2., &[-23.]),
        (-1., &[-23.]),
        (0.5, &[-23.]),
    ] {
        let mut state = [0., 0., 0., 1., 0., mesh];
        let output = build(&mut state, &emit(0, 2), &commands, &[], &[2, 2]);
        assert_eq!(&output[..expected.len()], expected);
    }
}

#[test]
fn place_moves_only_what_its_block_drew_and_blocks_nest() {
    // Registers: 0, 1, 2, and the half turn about Y.
    let point = |id: [u32; 3]| [&[Command::Vertex as u32, 3][..], &id].concat();
    let records = [
        point([1, 0, 0]),
        vec![Command::Place as u32, 6, 0, 1, 0, 2, 2, 2],
        vec![Command::Place as u32, 7, 1, 0, 0, 0, 1, 0, 0],
        vec![Command::End as u32, 0],
        vec![Command::Triangle as u32, 3, 0, 1, 2],
        point([2, 1, 0]),
    ];
    let start: Vec<usize> = (0..records.len())
        .map(|i| records[..i].iter().map(Vec::len).sum())
        .collect();
    let commands = records.concat();
    let program =
        |order: &[usize]| -> Vec<u32> { order.iter().flat_map(|&i| emit(start[i], 0)).collect() };
    let draw = |order: &[usize]| {
        let mut state = [0., 0., 0., 0., 1., 2.];
        build(&mut state, &program(order), &commands, &[], &[0])
    };
    let output = draw(&[0, 1, 0, 2, 5, 3, 3, 4]);
    // The inner block turns (2, 1, 0) to (-2, 1, 0) and moves it to (-1, 1, 0).
    assert_eq!(output[4..13], [1., 0., 0., 2., 1., 0., -2., 3., 0.],);
    // A block must close, and only once.
    for order in [&[0, 1][..], &[0, 3]] {
        assert_eq!(draw(order)[0], -1.);
    }
    let nest = |blocks| {
        [
            vec![0, 5, 2, 0, 3],
            vec![1; blocks],
            vec![3; blocks],
            vec![4],
        ]
        .concat()
    };
    assert_eq!(draw(&nest(128))[0], 0.);
    assert_eq!(draw(&nest(129))[0], -1.);
}

#[test]
fn each_mesh_and_the_whole_drawing_have_vertex_limits() {
    // 63 flat bands of 256 facets give each lathe 64,512 vertices.
    let mut lathe = vec![Command::Lathe as u32, 7 + 128, 0, 1, 0, 0, 0, 0, 0];
    for i in 0..64 {
        lathe.extend([2, if i % 2 == 0 { 0 } else { 2 }]);
    }
    // Registers 0, 2, 3, 4 and 5 hold the mesh numbers 0 to 4.
    let draw = |meshes: &[u32]| {
        let mut state = [0., 0., 0., 0., 256., 1., 2., 3., 4.];
        let code: Vec<u32> = meshes.iter().flat_map(|&mesh| emit(0, mesh)).collect();
        build(&mut state, &code, &lathe, &[], &[0; 5])
    };
    assert_eq!(draw(&[0; 4]), [-4., 200_001., 3.]);
    let full = [[0; 3], [2; 3], [3; 3], [4; 3], [5; 3]];
    assert_eq!(draw(full.as_flattened()), [-24., 12.]);
}

#[test]
fn lathe_arguments_are_checked_when_they_are_known() {
    let commands = [Command::Lathe as u32, 11, 0, 1, 2, 2, 2, 2, 2, 3, 2, 3, 3];
    let draw = |axis: f64, segments: f64| {
        let mut state = [0., 0., 0., axis, segments, 0., 1.];
        build(&mut state, &emit(0, 2), &commands, &[], &[0])[0]
    };
    assert_eq!(draw(1., 8.), 0.);
    for (axis, segments) in [
        (3., 8.),
        (0.5, 8.),
        (1., 2.),
        (1., 257.),
        (1., 8.5),
        (-1., 8.),
    ] {
        assert_eq!(draw(axis, segments), -25.);
    }
}

#[test]
fn trigonometry_and_placement_values_are_not_folded() {
    assert_eq!(exact(Op::Sin, 1., 0., 0.), None);
    assert_eq!(exact(Op::Input, 1., 0., 0.), None);
}

#[test]
fn surface_indices_may_point_forward_but_cannot_escape_a_piece() {
    let input = [
        3., 0., 1., 2., 5., 0., 0., 0., 0., 0., 5., 1., 0., 0., 0., 0., 5., 0., 1., 0., 0., 0.,
    ];
    assert_eq!(&shape(7, &input)[..4], &[0., 3., 3., 0.]);
    assert_eq!(shape(7, &input[..16]), [-13.]);
    assert_eq!(shape(6, &[1., 1., 0., 0., 0., 0., 0., 1.]), [-13.]);
    assert_eq!(shape(6, &[1., 0., 0.]), [-1.]);
}

#[test]
fn normals_validate_stride_and_local_indices() {
    assert!(!normals(&mut [0.; 10], &[]));
    assert!(!normals(&mut [0.; 11], &[0, 0]));
    assert!(!normals(&mut [0.; 11], &[0, 0, 1]));
}

#[test]
fn a_swept_path_has_at_most_32_turns_and_a_radius_below_1000_m() {
    let sweep = |degrees: f64, radius: f64| {
        let section = [0., 0., 0.1, 0., 0., 0.1];
        let row = [degrees, radius, 1.];
        draw(
            Command::Sweep,
            &[&[13., 3., 1., 1., 0.], &section[..], &[90.], &row].concat(),
        )[0]
    };
    assert_eq!([sweep(11_520., 1.), sweep(1., 999.)], [0., 0.]);
    assert_eq!([sweep(11_521., 1.), sweep(1., 1000.)], [-22., -22.]);
}
