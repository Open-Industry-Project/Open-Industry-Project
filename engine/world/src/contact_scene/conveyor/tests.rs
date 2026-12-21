use super::*;

fn catalog() -> Value {
    let root: Value = serde_json::from_slice(include_bytes!("../../../web/catalog.json")).unwrap();
    root["binding"]["catalog"]["contact"].clone()
}
fn template<'a>(rows: &'a Value, id: &str) -> &'a Value {
    rows.as_array()
        .unwrap()
        .iter()
        .find(|r| r["id"] == id)
        .unwrap()
}

fn fixture(id: &str, params: Value) -> Value {
    json!({"id":id,"params":params,"position":[0,0,0],"rotationY":0})
}

#[test]
fn arc_has_one_rotation_field_and_two_linear_ends() {
    let rows = catalog();
    let row = template(&rows, CURVED_ROLLER);
    let part = fixture(
        "arc",
        json!({"innerRadius":0.9,"width":0.8,"sweepDeg":72,"outerGuard":false,"speed":1.3,"encoderTag":"Moved"}),
    );
    let beds = resolve([(&part, row)]).unwrap();
    let mut built = recipe(row, &part, &beds).unwrap();
    super::super::configure(&mut built, &part, false).unwrap();
    let layout = &built["layout"];
    let device = &built["parts"][0];
    assert_eq!(layout["bodies"][1]["pieces"], 10);
    assert_eq!(layout["decks"], json!([[2, 0, 10]]));
    assert_eq!(device["slots"], json!([[0, 1, 2, 3, 4, 5, 6, 7], [8], [9]]));
    assert_eq!(layout["facets"][0][4].as_f64(), Some(1.));
    assert_eq!(layout["facets"][8][3].as_f64(), Some(-1.3));
    assert_eq!(built["ends"][0][2].as_f64(), Some(0.002));
    assert_eq!(beds["arc"].placed.len(), 10);
}

#[test]
fn spur_meets_both_edges_of_a_straight_guard_opening() {
    let rows = catalog();
    let straight = template(&rows, ROLLER);
    let spur = template(&rows, SPUR);
    let host = fixture("main", json!({"width":0.8,"length":4.}));
    let mut arm = fixture("arm", json!({"width":0.8,"length":2.}));
    let yaw = PI / 3.;
    arm["position"] = json!([0., 0., 0.42 + libm::sin(yaw)]);
    arm["rotationY"] = json!(yaw);
    let beds = resolve([(&host, straight), (&arm, spur)]).unwrap();
    assert_eq!(beds["main"].trims[1].len(), 1);
    assert!(beds["main"].trims[0].is_empty());
    let [left, right] = beds["arm"].bounds;
    assert!(left[1].unwrap() < right[1].unwrap());
    let isolated = resolve([(&arm, spur)]).unwrap();
    assert!(!isolated["arm"].same_openings(&beds["arm"]));
    assert_eq!(isolated["arm"].ends, beds["arm"].ends);
}

#[test]
fn invalid_curve_and_spur_data_does_not_generate_partial_geometry() {
    let rows = catalog();
    for (id, p) in [
        (CURVE, json!({"sweepDeg":0})),
        (CURVED_ROLLER, json!({"sweepDeg":1e12})),
        (CURVE, json!({"innerRadius":-1})),
        (SPUR, json!({"angleFrontDeg":90})),
        (SPUR_ROLLER, json!({"guardGaps":[[0,1]]})),
    ] {
        assert!(resolve([(&fixture("bad", p), template(&rows, id))]).is_none());
    }
}
