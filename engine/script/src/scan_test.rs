use super::{
    compile,
    tests::{bind, step},
};
use serde_json::{Value, json};

fn script(body: &str) -> Value {
    serde_json::from_str(&compile(&format!("oip Test {{\n{body}\n}}"))).unwrap()
}

#[test]
fn ten_thousand_pairs_run_in_a_compact_scan() {
    let result = script(
        r#"
        input eyes: [bool;10000] = "Eye";
        output lamps: [bool;10000] = "Lamp";
        for i in 0..len(eyes) { write lamps[i] = !eyes[i]; }
    "#,
    );
    assert_eq!(result["params"]["eyes"]["length"], 10000, "{result}");
    let program = &result["program"];
    assert_eq!(
        program["inputs"],
        json!([{"tag":"eyes","type":"BOOL","length":10000}])
    );
    assert!(program["code"].as_array().unwrap().len() < 100);
    let mut plan = bind(&result);
    let input: Vec<_> = (0..10000).map(|i| f64::from(i % 3 == 0)).collect();
    let expected: Vec<_> = input.iter().map(|&x| 1. - x).collect();
    step(&mut plan, &input, &expected);
    step(&mut plan, &expected, &input);
}

#[test]
fn ten_thousand_scalar_pairs_use_distinct_slots() {
    let mut text = String::new();
    for i in 0..10000 {
        text.push_str(&format!(
            r#"input x{i}: int = "In{i}"; output y{i}: dint = "Out{i}"; write y{i}=x{i};"#
        ));
    }
    let mut plan = bind(&script(&text));
    let input: Vec<_> = (0..10000).map(|i| i as f64).collect();
    step(&mut plan, &input, &input);
}

#[test]
fn array_cells_can_feed_ten_thousand_independent_scalar_writers() {
    let mut source = String::from(
        r#"
        input x:[int;10000]="X";
        output y:[int;10000]="Y";
        state saved:[number;10000]=[1;10000];
        next saved=x;
        write y=saved;
    "#,
    );
    for i in 0..10000 {
        source.push_str(&format!(
            r#"output z{i}:int="Z{i}";write z{i}=x[{i}]+saved[{i}]-previous(y)[{i}];"#
        ));
    }
    let result = script(&source);
    let mut plan = bind(&result);
    let data: Vec<_> = (0..10000).map(|i| i as f64).collect();
    let old: Vec<_> = data.iter().rev().copied().collect();
    let expected: Vec<_> = data.iter().zip(&old).map(|(x, y)| 2. * x - y).collect();
    step(
        &mut plan,
        &[data.clone(), old].concat(),
        &[data, expected].concat(),
    );
}

#[test]
fn indexed_state_and_previous_array_are_sampled_before_commit() {
    let result = script(
        r#"
        record Meter { count: number, active: bool }
        input events: [bool; 10000] = "Event";
        output totals: [dint; 10000] = "Total";
        state meters: [Meter; 10000] = [Meter(0,false);10000];
        for i in 0..10000 {
            next meters[i].active = events[i];
            next meters[i].count = meters[i].count + (meters[i].active ? 10 : 1);
            write totals[i] = previous(totals)[i] + meters[i].count;
        }
    "#,
    );
    let mut plan = bind(&result);
    assert_eq!(
        result["program"]["inputs"][1],
        json!({"tag":"totals","type":"DINT","length":10000,"previous":true})
    );
    assert_eq!(
        result["program"]["fields"][19999],
        "boolean:meters[9999].active"
    );
    let mut inputs = vec![0.; 20000];
    inputs[9999] = 1.;
    step(&mut plan, &inputs, &vec![1.; 10000]);
    inputs[10000..].fill(1.);
    let mut expected = vec![3.; 10000];
    expected[9999] = 12.;
    step(&mut plan, &inputs, &expected);
}

#[test]
fn out_of_range_dynamic_indices_neither_alias_nor_retain_stale_output() {
    let result = script(
        r#"
        input idx: real = "Index";
        input flags: [real;3]="F";
        input extra: int="X";
        output first: int="First";
        output picked: [real;3]="Selected";
        output last: bool="Last";
        write first=flags[idx];
        write picked[idx]=extra;
        write last=driven(flags)[idx];
    "#,
    );
    let mut plan = bind(&result);
    step(&mut plan, &[1., 10., 20., 30., 7.], &[20., 0., 7., 0., 1.]);
    for idx in [-1., 0.5, 3., 50000.] {
        step(&mut plan, &[idx, 10., 20., 30., 7.], &[0., 0., 0., 0., 0.]);
    }
}

#[test]
fn arrays_can_be_assigned_as_whole_values() {
    let result = script(
        r#"
        input incoming: [real;3]="In";
        output outgoing: [real;3]="Out";
        write outgoing=incoming;
    "#,
    );
    step(&mut bind(&result), &[1., 2., 3.], &[1., 2., 3.]);
}

#[test]
fn wide_function_loops_hold_local_values_without_aliasing_the_caller() {
    let result = script(
        r#"
        fn reverse(a:[number;10000]) -> [number;10000] {
            for i in 0..5000 {
                let other = 9999-i;
                let first = a[i];
                a[i] = a[other];
                a[other] = first;
            }
            return a;
        }
        fn sum(a:[number;10000]) -> number {
            let total=0;
            for i in 0..len(a) { total=total+a[i]; }
            return total;
        }
        input incoming: [real;10000]="In";
        output outgoing: [real;10000]="Out";
        output total: real="Total";
        output original: real="First";
        write outgoing=reverse(incoming);
        write total=sum(incoming);
        write original=incoming[0];
    "#,
    );
    let mut plan = bind(&result);
    assert!(result["program"]["code"].as_array().unwrap().len() < 300);
    // Only reverse needs a second input-sized buffer. sum reads its argument.
    assert!(result["program"]["registers"].as_array().unwrap().len() < 20100);
    let input: Vec<_> = (0..10000).map(|i| i as f64).collect();
    let mut expected: Vec<_> = input.iter().copied().rev().collect();
    expected.extend([49995000., 0.]);
    step(&mut plan, &input, &expected);
    step(
        &mut plan,
        &[2.; 10000],
        &[[2.; 10000].as_slice(), &[20000., 2.]].concat(),
    );
}

#[test]
fn nested_structural_indices_do_not_cross_a_record_boundary() {
    let result = script(
        r#"
        record Row { start:number, values:[number;2] }
        state rows:[Row;2]=[Row(10,[1,2]),Row(20,[3,4])];
        input i: int="I";
        input j: int="J";
        output data: [int;4]="Data";
        output value: int="Value";
        next rows[i].values[j]=7;
        for r in 0..2 { for c in 0..2 { write data[r*2+c]=rows[r].values[c]; } }
        write value=rows[i].values[j];
    "#,
    );
    let mut plan = bind(&result);
    for invalid in [[0., 2.], [0.5, 1.], [0., -1.], [1., 0.5], [3., 0.]] {
        step(&mut plan, &invalid, &[1., 2., 3., 4., 0.]);
    }
    step(&mut plan, &[1., 0.], &[1., 2., 7., 4., 7.]);
}

#[test]
fn two_contiguous_state_updates_read_the_same_generation() {
    let result = script(
        r#"
        input x: [int;10000]="X";
        output y: [int;10000]="Y";
        state a:[number;10000]=[0;10000];
        state b:[number;10000]=[0;10000];
        next a=x;
        next b=a;
        write y=b;
    "#,
    );
    let mut plan = bind(&result);
    assert!(result["program"]["code"].as_array().unwrap().len() < 100);
    step(&mut plan, &[1.; 10000], &[0.; 10000]);
    step(&mut plan, &[2.; 10000], &[1.; 10000]);
}

#[test]
fn overlapping_writes_follow_iteration_then_statement_order_in_each_phase() {
    let result = script(
        r#"
        state counts:[number;4]=[0;4];
        output y:[int;4]="Y";
        for i in 0..3 {
            next counts[i]=i;
            for j in 0..1 { next counts[i+j+1]=8; }
            write y[i]=counts[i];
            write y[i+1]=len(y);
        }
    "#,
    );
    step(&mut bind(&result), &[], &[0., 1., 2., 4.]);
}

#[test]
fn invalid_outer_index_cannot_be_cancelled_by_an_inner_index() {
    let result = script(
        r#"
        state x:[[number;2];1]=[[3,4]];
        input i:int="I";
        output y:[int;3]="Y";
        next x[i][-i]=7;
        write y[0]=x[i][-i];
        write y[1]=x[0][0];
        write y[2]=x[0][1];
    "#,
    );
    let mut plan = bind(&result);
    step(&mut plan, &[1.], &[0., 3., 4.]);
    step(&mut plan, &[0.], &[7., 7., 4.]);
}

#[test]
fn only_changes_to_persistent_array_cells_request_another_scan() {
    let result = script(
        r#"
        state x:[bool;10000]=[false;10000];
        input i:bool="I";
        output y:bool="Y";
        next x[9999]=i;
        write y=x[9999];
    "#,
    );
    let mut plan = bind(&result);
    plan.logic_inputs(0).unwrap()[0] = 0.;
    let idle = plan.logic_step(0, 0.1).unwrap();
    for value in [1., 0., 1.] {
        plan.logic_inputs(0).unwrap()[0] = value;
        assert_ne!(plan.logic_step(0, 0.1).unwrap(), idle);
        assert_eq!(plan.logic_outputs(0).unwrap(), &[value]);
        assert_eq!(plan.logic_step(0, 0.1).unwrap(), idle);
    }
}

#[test]
fn repeated_record_updates_match_a_host_model_of_each_scan() {
    let result = script(
        r#"
        record Cell { seen:bool, lanes:[number;3] }
        state cells:[Cell;29]=[Cell(false,[1,-2,3]);29];
        input target:[real;29]="Target";
        input lane:[real;29]="Lane";
        input data:[int;29]="Data";
        input flag:[bool;29]="Flag";
        output counts:[dint;29]="Count";
        output picked:[int;29]="Picked";
        output routed:[int;29]="Routed";
        output source:[int;29]="Source";
        output valid:[bool;29]="Valid";
        fn route(xs:[number;29], addresses:[number;29]) -> [number;29] {
            let original=xs;
            for i in 0..len(xs) {
                let old=xs[i];
                xs[i]=xs[addresses[i]]-original[i];
                xs[addresses[i]]=old;
            }
            return xs;
        }
        for i in 0..len(cells) {
            next cells[i].seen=flag[i];
            next cells[target[i]].lanes[lane[i]]=data[i]+(cells[i].seen ? 1 : 0);
            write counts[i]=previous(counts)[i]+cells[i].lanes[0];
            write picked[i]=cells[target[i]].lanes[lane[i]];
            write valid[i]=driven(flag)[i] && cells[i].seen;
        }
        write routed=route(data,target);
        write source=data;
        "#,
    );
    const N: usize = 29;
    let mut plan = bind(&result);
    let mut seen = [false; N];
    let mut lanes = [[1., -2., 3.]; N];
    let mut counts = [0.; N];
    let mut fields = [0.; 4 * N];
    assert_eq!(
        result["program"]["fields"][4 * N - 1],
        "number:cells[28].lanes[2]"
    );
    // Each run includes collisions, misses and non-integral addresses.
    for tick in 0..113 {
        let target: [f64; N] = std::array::from_fn(|i| {
            let x = (tick * 7 + i * i) % 37;
            if x == 0 { 2.5 } else { x as f64 - 3. }
        });
        let lane: [f64; N] = std::array::from_fn(|i| [-1., 0., 1., 2., 3., 0.5][(i + tick) % 6]);
        let data: [f64; N] = std::array::from_fn(|i| ((tick + 3) * (i + 1) % 31) as f64 - 11.);
        let flag: [f64; N] = std::array::from_fn(|i| [0., -1., 2., f64::NAN][(tick + i) % 4]);
        let inputs = [target, lane, data, flag, counts].concat();
        let row = |i: usize| (0..N).position(|r| r as f64 == target[i]);
        let address = |i: usize| Some((row(i)?, (0..3).position(|j| j as f64 == lane[i])?));
        let mut routed = data;
        for i in 0..N {
            if let Some((r, c)) = address(i) {
                lanes[r][c] = data[i] + f64::from(seen[i]);
            }
            seen[i] = flag[i].is_finite() && flag[i] != 0.;
            let old = routed[i];
            routed[i] = row(i).map_or(0., |r| routed[r]) - data[i];
            if let Some(r) = row(i) {
                routed[r] = old;
            }
        }
        for i in 0..N {
            counts[i] += lanes[i][0];
        }
        let picked = std::array::from_fn(|i| address(i).map_or(0., |(r, c)| lanes[r][c]));
        step(
            &mut plan,
            &inputs,
            &[counts, picked, routed, data, seen.map(f64::from)].concat(),
        );
        assert!(plan.logic_state(0, &mut fields));
        for i in 0..N {
            assert_eq!(fields[i * 4], f64::from(seen[i]));
            assert_eq!(fields[i * 4 + 1..i * 4 + 4], lanes[i]);
        }
    }
}

#[test]
fn small_and_large_function_loops_have_the_same_dynamic_bounds_rules() {
    for end in [3, 8, 9, 20] {
        let result = script(&format!(
            r#"
            fn total(x:[number;2])->number {{
                let y=0;
                for i in 0..{end} {{
                    y=y+x[i];
                    x[i]=100;
                }}
                return y;
            }}
            input inf:int="Index";
            input x:[int;2]="X";
            output n:int="N";
            write n=total(x)+x[inf];
        "#
        ));
        step(&mut bind(&result), &[1., 2., 3.], &[8.]);
    }
}

#[test]
fn default_tag_validation_checks_array_cells_in_either_declaration_order() {
    for (why, body) in [
        (
            "duplicate",
            r#"output x:[int;2]="X"; output y:int="X[1]"; write x=[0,1]; write y=3;"#,
        ),
        (
            "type_mismatch",
            r#"input y:bool="X[1]"; output x:[int;2]="X"; write x=[0,1];"#,
        ),
        (
            "type_mismatch",
            r#"input x:[dint;2]="X"; output y:int="X[1]"; write y=1;"#,
        ),
    ] {
        let result = script(body);
        assert_eq!(result["code"], why, "{result}");
    }
    let adjacent =
        script(r#"output x:[int;2]="X"; output y:int="X[2]"; write x=[0,1]; write y=3;"#);
    step(&mut bind(&adjacent), &[], &[0., 1., 3.]);
}

#[test]
fn oversized_declarations_fail_before_allocating_the_expanded_values() {
    for body in [
        r#"input a:[bool;1048576]="A"; input b:bool="B"; output y:bool="Y"; write y=b;"#,
        r#"input a:[bool;1048576]="A"; output y:bool="Y"; write y=previous(y);"#,
        r#"output x:[bool;1048576]="A"; output y:bool="B";"#,
        r#"state x:bool=false;state huge:[number;1048576]=[0;1048576];output y:bool="Y";write y=x;"#,
        r#"fn f(a:[number;1048576],b:bool)->bool{return b;} passive;"#,
        r#"record Huge { data:[bool;1048576] } draw { fn f(a:Huge) {} }"#,
        r#"input x:[dint;4294967295]="X";"#,
    ] {
        let result = script(body);
        assert_eq!(result["code"], "limit", "{body}");
    }
}

#[test]
fn constant_subscripts_check_the_complete_expression() {
    for index in [
        "(2)",
        "len(y)",
        "1 + 1",
        "1 / 2",
        "-(2 - 1)",
        "max(0, len(x))",
    ] {
        let result = script(&format!(
            r#"state x:[number;2]=[1,2];
            output y:[real;2]="Y";
            write y[{index}]=x[0];"#
        ));
        assert_eq!(result["code"], "invalid_value", "{index}: {result}");
    }
    let result = script(
        r#"state x:[number;2]=[1,2];
        output y:[real;2]="Y";
        next x[len(x)-1]=3;
        write y[0]=x[1+0];
        write y[1]=x[0];"#,
    );
    step(&mut bind(&result), &[], &[3., 1.]);
}

#[test]
fn function_arguments_and_loop_expressions_stay_dynamic_after_inlining() {
    for end in [2, 9] {
        let result = script(&format!(
            r#"output y:real="Y";
            fn sample(x:[number;2], at:number)->number {{
                let sum=x[(at)];
                for i in 0..{end} {{ sum=sum+x[i + 1]; }}
                return sum;
            }}
            write y=sample([5,7],2);"#
        ));
        step(&mut bind(&result), &[], &[7.]);
    }
}

#[test]
fn mode_and_edge_can_share_a_name_without_a_dependency_cycle() {
    let result = script(
        r#"output pulse:bool="Pulse";
        machine warm { warm -> cold when warm; }
        edge warm=rising(in(warm));
        write pulse=warm;"#,
    );
    let mut plan = bind(&result);
    step(&mut plan, &[], &[1.]);
    step(&mut plan, &[], &[0.]);
    let cycle = script(
        r#"output pulse:bool="Pulse";
        machine warm {}
        edge warm=rising(in(warm) && warm);
        write pulse=warm;"#,
    );
    assert_eq!(cycle["code"], "invalid_value");
}

#[test]
fn reject_invalid_ports_subscripts_and_excessive_work() {
    for (code, body) in [
        ("type_mismatch", "write y=x;"),
        ("type_mismatch", "write y[0]=true;"),
        ("invalid_value", "write y[3]=0;"),
        ("invalid_value", "write y[0]=x[-1];"),
        ("invalid_value", "write y[0]=x[1.5];"),
        ("invalid_value", "for i in 0..0 { write y[i]=1; }"),
        ("duplicate", "write y=[1,2,3]; write y[1]=2;"),
        (
            "limit",
            "for i in 0..10000 {for j in 0..10000 { write y[i]=x[j]; }}",
        ),
    ] {
        let result = script(&format!(
            r#"input x:[int;2]="X"; output y:[real;3]="Y"; {body}"#
        ));
        assert_eq!(result["code"], code, "{body}: {result}");
    }
}
