use super::*;
const CATALOG: &[u8] = include_bytes!("../../../web/catalog.json");

fn station(name: &str, params: Value) -> Option<Value> {
    let catalog: Value = serde_json::from_slice(CATALOG).unwrap();
    let mut row = catalog["binding"]["catalog"]["contact"]
        .as_array()?
        .iter()
        .find(|r| r["id"] == name)?
        .clone();
    super::super::configure(&mut row, &json!({"params":params}), false)?;
    Some(row)
}

#[test]
fn guards_precede_flex_decks_without_changing_facet_slots() {
    let row = station(
        "oip.flex-conveyor",
        json!({"sideGuides":true,"width":0.7,"points":[[3,0],[5,2],[8,2]]}),
    )
    .unwrap();
    let d = &row["parts"][0];
    assert_eq!(d["rig"]["count"], 48);
    assert_eq!(d["bodies"][0], 34);
    assert_eq!(row["layout"]["decks"][0], json!([34, 0, 1]));
    assert_eq!(row["layout"]["decks"][15], json!([49, 15, 1]));
    assert_eq!(d["rig"]["packet"][6 + 32 * 4], 34);
    assert_eq!(d["beams"][0]["range"].as_f64(), Some(0.7));
    assert!(d["motor"]["joints"]["h0"].as_f64().unwrap().abs() > 0.001);
    assert!(station("oip.flex-conveyor", json!({"points":[[3],[5,2]]})).is_none());
}

#[test]
fn turntable_ends_and_grip_share_the_lane_width() {
    let row = station(
        "oip.turntable-conveyor",
        json!({"width":2.0,"deckAngleDeg":45,"fpmUnits":true,"speedFpmTag":"Setpoint"}),
    )
    .unwrap();
    assert_eq!(row["ends"][0][0].as_f64(), Some(1.5));
    assert_eq!(row["ends"][1][0].as_f64(), Some(-1.5));
    assert_eq!(row["cargo"]["grips"][0]["half"][2].as_f64(), Some(1.));
    assert_eq!(row["parts"][0]["motor"]["lane"], "Setpoint");
    assert_eq!(row["parts"][0]["motor"]["initial"], 45);
    assert!(station("oip.turntable-conveyor", json!({"width":0})).is_none());
}

#[test]
fn dispenser_and_scanner_keep_their_product_bindings() {
    let row = station(
        "oip.pallet-dispenser",
        json!({"capacity":4,"palletSize":"1200x800","mass":17,"standHeight":1.2}),
    )
    .unwrap();
    let spec = &row["cargo"]["dispensers"][0]["spec"];
    assert_eq!(row["parts"][0]["rig"]["magazine"]["count"], 4);
    assert_eq!(spec["mass"].as_f64(), Some(17.));
    assert_eq!(spec["half"][2].as_f64(), Some(0.4));
    assert_eq!(
        row["cargo"]["shapeRefs"][spec["shape"].as_str().unwrap()]["params"]["size"],
        "1200x800"
    );
    assert!(station("oip.pallet-dispenser", json!({"capacity":11})).is_none());
    let row = station(
        "oip.barcode-scanner",
        json!({"width":1.8,"codeMark":"SKU","codeTag":"Code"}),
    )
    .unwrap();
    let device = &row["parts"][0];
    assert_eq!(device["reader"]["mark"], "SKU");
    assert_eq!(device["reader"]["code"], "Code");
    assert_eq!(device["zones"][0]["hx"].as_f64(), Some(0.9));
    assert_eq!(device["beams"][0]["range"].as_f64(), Some(1.8));
}
