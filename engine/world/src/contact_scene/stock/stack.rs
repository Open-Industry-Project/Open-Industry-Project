//! Course centers in the load's coordinates. Alternating courses turn by
//! 180 degrees. The default pallet has a 13 mm overhang offset.
use super::shape::{DEFAULT_HEIGHT, DEFAULT_SIZE, Shape};
use serde_json::{Value, json};

type Case = (f64, f64, bool);
const STANDARD: [Case; 5] = [
    (-0.3, 0.3, false),
    (0.3, 0.3, false),
    (-0.4, -0.2, true),
    (0., -0.2, true),
    (0.4, -0.2, true),
];
const NARROW: [Case; 4] = [
    (-0.3, 0.2, false),
    (0.3, 0.2, false),
    (-0.3, -0.2, false),
    (0.3, -0.2, false),
];
const SQUARE: [Case; 4] = [
    (-0.2, 0.3, false),
    (0.3, 0.2, true),
    (0.2, -0.3, false),
    (-0.3, -0.2, true),
];

fn layer(size: &str) -> Option<(&'static [Case], f64)> {
    match size {
        DEFAULT_SIZE => Some((&STANDARD, 0.013)),
        "1200x1000" => Some((&STANDARD, 0.)),
        "1200x800" => Some((&NARROW, 0.)),
        "1165x1165" | "1100x1100" | "1067x1067" => Some((&SQUARE, 0.)),
        _ => None,
    }
}

fn dress(params: &Value, wrap: bool) -> Option<Value> {
    if !wrap {
        return Some(json!([]));
    }
    let color = super::super::settings::rgb(&params["filmColor"])?.map(|c| {
        if c <= 0.04045 {
            c / 12.92
        } else {
            libm::pow((c + 0.055) / 1.055, 2.4)
        }
    });
    let opacity = params["filmOpacity"].as_f64()?.clamp(0.05, 1.);
    Some(json!([{"id":"film","color":color,"opacity":opacity}]))
}

struct Product {
    item: Value,
    body: Value,
}

impl Product {
    fn bind(row: &Value, i: usize, product: &str, params: Value, refs: &mut Value) -> Option<Self> {
        let mut item = row["cargo"]["stock"].get(i)?.clone();
        let mut body = row["layout"]["bodies"].get(i + 1)?.clone();
        let spec = &mut item["spec"];
        if spec["product"] != product || spec["owned"] != true {
            return None;
        }
        let shape = Shape::bind(spec, &params, refs)?;
        shape.body(&mut body, spec["mass"].as_f64()?)?;
        Some(Self { item, body })
    }

    fn place(&self, row: &mut Value, pos: [f64; 3], turns: i32) -> Option<()> {
        let stock = row["cargo"]["stock"].as_array_mut()?;
        let mut item = self.item.clone();
        item["id"] = (stock.len() + 1).into();
        item["body"] = (stock.len() + 2).into();
        stock.push(item);
        row["layout"]["bodies"]
            .as_array_mut()?
            .push(self.body.clone());
        row["layout"]["stock"]
            .as_array_mut()?
            .push(self.item["spec"]["half"].clone());
        let yaw = f64::from(turns) * std::f64::consts::FRAC_PI_2;
        let [x, y, z] = pos;
        row["poses"].as_array_mut()?.push(json!([
            x,
            y,
            z,
            0.,
            libm::sin(yaw / 2.),
            0.,
            libm::cos(yaw / 2.)
        ]));
        Some(())
    }
}

pub(in crate::contact_scene) fn configure(
    row: &mut Value,
    part: &Value,
    filed: bool,
) -> Option<()> {
    let mut params = row["defaults"].clone();
    for (name, value) in part["params"].as_object()? {
        *params.get_mut(name)? = value.clone();
    }
    *row["parts"][0]["rig"].get_mut("params")? = params.clone();
    let wrap = params["wrapped"].as_bool()?;
    let unit = &mut row["cargo"]["units"][0];
    unit["marks"] = json!({"loadId":params["loadId"].as_str()?,"wrapped":wrap});
    unit["join"] = wrap.into();
    unit["dress"] = dress(&params, wrap)?;
    unit["stacked"] = json!([]);
    let courses = if filed {
        0
    } else {
        params["courses"].as_f64()?.round().clamp(0., 8.) as usize
    };
    let mut refs = json!({});
    let stack = if courses > 0 {
        let size = params["size"].as_str()?;
        let (cases, dx) = layer(size)?;
        let height = params["palletHeight"].as_f64()?;
        let ph = if height > 0. {
            height.clamp(0.1, 0.2)
        } else {
            DEFAULT_HEIGHT
        };
        let mut base = json!({});
        if size != DEFAULT_SIZE {
            base["size"] = size.into();
        }
        if ph != DEFAULT_HEIGHT {
            base["height"] = ph.into();
        }
        let pallet = Product::bind(row, 0, "oip.pallet", base, &mut refs)?;
        let height = params["caseHeight"].as_f64()?;
        let ch = if height > 0. {
            height.clamp(0.05, 1.)
        } else {
            0.4
        };
        let mut carton = json!({"length":0.6,"height":ch,"width":0.4,"color":params["caseColor"]});
        let mass = params["mass"].as_f64()?;
        if mass > 0. {
            carton["mass"] = ((mass - 20.) / (courses * cases.len()) as f64)
                .max(0.01)
                .into();
        }
        let carton = Product::bind(row, 1, "oip.box", carton, &mut refs)?;
        Some((pallet, carton, cases, dx, ph, ch))
    } else {
        None
    };
    row["cargo"]["stock"].as_array_mut()?.clear();
    row["layout"]["stock"].as_array_mut()?.clear();
    row["layout"]["bodies"].as_array_mut()?.truncate(1);
    row["poses"].as_array_mut()?.truncate(1);
    row["cargo"]["shapeRefs"] = refs;
    if let Some((pallet, carton, cases, dx, ph, ch)) = stack {
        pallet.place(row, [0., ph / 2., 0.], 0)?;
        for c in 0..courses {
            let flip = if c % 2 == 0 { 1. } else { -1. };
            for &(x, z, turned) in cases {
                let turns = if turned { -1 } else { 0 } + if flip < 0. { 2 } else { 0 };
                carton.place(
                    row,
                    [dx + flip * x, ph + ch * (c as f64 + 0.5), flip * z],
                    turns,
                )?;
            }
        }
        row["cargo"]["units"][0]["stacked"] =
            json!((0..=courses * cases.len()).collect::<Vec<_>>());
    }
    Some(())
}
