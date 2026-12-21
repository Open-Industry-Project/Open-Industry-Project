//! URDF & SRDF parsers, RPY quaternion conversion, and mesh-path resolution (`core/urdf.ts`).
use crate::json::JsonVal;
use crate::xml::{XmlNode, parse_xml};
use std::collections::{HashMap, HashSet};

pub fn is_xacro_text(text: &str) -> bool {
    if text.contains("<xacro:") {
        return true;
    }
    if let Some(pos) = text.find("xmlns:xacro") {
        let rest = &text[pos + "xmlns:xacro".len()..];
        if rest.trim_start().starts_with('=') {
            return true;
        }
    }
    // Check `= "..."` or `= '...'` attribute containing `${`
    let bytes = text.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'=' {
            i += 1;
            while i < bytes.len() && bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            if i < bytes.len() && (bytes[i] == b'"' || bytes[i] == b'\'') {
                let q = bytes[i];
                i += 1;
                let start = i;
                while i < bytes.len() && bytes[i] != q {
                    i += 1;
                }
                if text[start..i].contains("${") {
                    return true;
                }
                if i < bytes.len() {
                    i += 1;
                }
                continue;
            }
        }
        i += 1;
    }
    false
}

fn parse_num(s: Option<&str>, fallback: f64) -> f64 {
    s.and_then(|v| v.trim().parse::<f64>().ok())
        .filter(|n| n.is_finite())
        .unwrap_or(fallback)
}

fn parse_vec3(s: Option<&str>, fallback: [f64; 3]) -> [f64; 3] {
    let Some(raw) = s else { return fallback };
    let parts: Vec<f64> = raw
        .split_whitespace()
        .filter_map(|t| t.parse::<f64>().ok())
        .collect();
    if parts.len() == 3 && parts.iter().all(|n| n.is_finite()) {
        [parts[0], parts[1], parts[2]]
    } else {
        fallback
    }
}

fn parse_rgba(node: Option<&XmlNode>) -> Option<[f64; 4]> {
    let raw = node?.attr("rgba")?;
    let parts: Vec<f64> = raw
        .split_whitespace()
        .filter_map(|t| t.parse::<f64>().ok())
        .collect();
    if parts.len() == 4 && parts.iter().all(|n| n.is_finite()) {
        Some([parts[0], parts[1], parts[2], parts[3]])
    } else {
        None
    }
}

fn vec3_json(v: [f64; 3]) -> JsonVal {
    JsonVal::Arr(vec![JsonVal::Num(v[0]), JsonVal::Num(v[1]), JsonVal::Num(v[2])])
}

fn pose_json(node: Option<&XmlNode>) -> JsonVal {
    let xyz = parse_vec3(node.and_then(|o| o.attr("xyz")), [0.0, 0.0, 0.0]);
    let rpy = parse_vec3(node.and_then(|o| o.attr("rpy")), [0.0, 0.0, 0.0]);
    JsonVal::obj(vec![("xyz", vec3_json(xyz)), ("rpy", vec3_json(rpy))])
}

fn geometry_json(node: Option<&XmlNode>) -> Option<JsonVal> {
    let shape = node?.children.iter().find(|c| !c.name.starts_with('#'))?;
    match shape.name.as_str() {
        "mesh" => {
            let filename = shape.attr("filename")?;
            if filename.is_empty() {
                return None;
            }
            let scale = parse_vec3(shape.attr("scale"), [1.0, 1.0, 1.0]);
            Some(JsonVal::obj(vec![
                ("kind", JsonVal::Str("mesh".into())),
                ("filename", JsonVal::Str(filename.into())),
                ("scale", vec3_json(scale)),
            ]))
        }
        "box" => {
            let size = parse_vec3(shape.attr("size"), [0.0, 0.0, 0.0]);
            Some(JsonVal::obj(vec![
                ("kind", JsonVal::Str("box".into())),
                ("size", vec3_json(size)),
            ]))
        }
        "cylinder" => Some(JsonVal::obj(vec![
            ("kind", JsonVal::Str("cylinder".into())),
            ("radius", JsonVal::Num(parse_num(shape.attr("radius"), 0.0))),
            ("length", JsonVal::Num(parse_num(shape.attr("length"), 0.0))),
        ])),
        "sphere" => Some(JsonVal::obj(vec![
            ("kind", JsonVal::Str("sphere".into())),
            ("radius", JsonVal::Num(parse_num(shape.attr("radius"), 0.0))),
        ])),
        _ => None,
    }
}

pub fn parse_urdf_root(root: &XmlNode) -> Result<JsonVal, (&'static str, String)> {
    if root.name != "robot" {
        return Err((
            "not-urdf",
            format!("The file's root element is <{}>, not <robot>.", root.name),
        ));
    }

    let mut named: HashMap<&str, [f64; 4]> = HashMap::new();
    for m in root.kids("material") {
        if let (Some(name), Some(rgba)) = (m.attr("name"), parse_rgba(m.kid("color")))
            && !name.is_empty()
        {
            named.insert(name, rgba);
        }
    }

    let mut links = Vec::new();
    for l in root.kids("link") {
        let Some(name) = l.attr("name").filter(|n| !n.is_empty()) else {
            continue;
        };
        let mut visuals = Vec::new();
        for v in l.kids("visual") {
            let Some(geometry) = geometry_json(v.kid("geometry")) else {
                continue;
            };
            let mat = v.kid("material");
            let rgba = parse_rgba(mat.and_then(|m| m.kid("color"))).or_else(|| {
                mat.and_then(|m| m.attr("name"))
                    .and_then(|n| named.get(n).copied())
            });
            let mut entries = vec![
                ("origin", pose_json(v.kid("origin"))),
                ("geometry", geometry),
            ];
            if let Some(c) = rgba {
                entries.push((
                    "rgba",
                    JsonVal::Arr(vec![
                        JsonVal::Num(c[0]),
                        JsonVal::Num(c[1]),
                        JsonVal::Num(c[2]),
                        JsonVal::Num(c[3]),
                    ]),
                ));
            }
            visuals.push(JsonVal::obj(entries));
        }
        let mut collisions = Vec::new();
        for c in l.kids("collision") {
            if let Some(geometry) = geometry_json(c.kid("geometry")) {
                collisions.push(JsonVal::obj(vec![
                    ("origin", pose_json(c.kid("origin"))),
                    ("geometry", geometry),
                ]));
            }
        }
        links.push(JsonVal::obj(vec![
            ("name", JsonVal::Str(name.into())),
            ("visuals", JsonVal::Arr(visuals)),
            ("collisions", JsonVal::Arr(collisions)),
        ]));
    }
    if links.is_empty() {
        return Err(("no-links", "The robot has no links.".into()));
    }

    let mut joints = Vec::new();
    for j in root.kids("joint") {
        let jtype = j.attr("type").unwrap_or("");
        if !matches!(
            jtype,
            "revolute" | "continuous" | "prismatic" | "fixed" | "floating" | "planar"
        ) {
            continue;
        }
        let Some(name) = j.attr("name").filter(|n| !n.is_empty()) else {
            continue;
        };
        let Some(parent) = j
            .kid("parent")
            .and_then(|p| p.attr("link"))
            .filter(|n| !n.is_empty())
        else {
            continue;
        };
        let Some(child) = j
            .kid("child")
            .and_then(|c| c.attr("link"))
            .filter(|n| !n.is_empty())
        else {
            continue;
        };
        let mut entries = vec![
            ("name", JsonVal::Str(name.into())),
            ("type", JsonVal::Str(jtype.into())),
            ("parent", JsonVal::Str(parent.into())),
            ("child", JsonVal::Str(child.into())),
            ("origin", pose_json(j.kid("origin"))),
            (
                "axis",
                vec3_json(parse_vec3(
                    j.kid("axis").and_then(|a| a.attr("xyz")),
                    [1.0, 0.0, 0.0],
                )),
            ),
        ];
        if let Some(lim) = j.kid("limit") {
            let mut lim_entries = vec![
                ("lower", JsonVal::Num(parse_num(lim.attr("lower"), 0.0))),
                ("upper", JsonVal::Num(parse_num(lim.attr("upper"), 0.0))),
            ];
            if let Some(vel) = lim.attr("velocity") {
                lim_entries.push(("velocity", JsonVal::Num(parse_num(Some(vel), 0.0))));
            }
            entries.push(("limit", JsonVal::obj(lim_entries)));
        }
        if let Some(mim) = j.kid("mimic")
            && let Some(mj) = mim.attr("joint").filter(|n| !n.is_empty())
        {
            entries.push((
                "mimic",
                JsonVal::obj(vec![
                    ("joint", JsonVal::Str(mj.into())),
                    ("multiplier", JsonVal::Num(parse_num(mim.attr("multiplier"), 1.0))),
                    ("offset", JsonVal::Num(parse_num(mim.attr("offset"), 0.0))),
                ]),
            ));
        }
        joints.push(JsonVal::obj(entries));
    }

    Ok(JsonVal::obj(vec![
        ("name", JsonVal::Str(root.attr("name").unwrap_or("").into())),
        ("links", JsonVal::Arr(links)),
        ("joints", JsonVal::Arr(joints)),
    ]))
}

pub fn parse_urdf(text: &str) -> Result<JsonVal, (&'static str, String)> {
    if is_xacro_text(text) {
        return Err(("xacro", "This is a xacro file. Expand it to URDF first.".into()));
    }
    let root = parse_xml(text, "URDF").map_err(|e| ("not-urdf", e))?;
    parse_urdf_root(&root)
}

pub fn parse_srdf(text: &str) -> Option<JsonVal> {
    let root = parse_xml(text, "SRDF").ok()?;
    if root.name != "robot" {
        return None;
    }
    let mut poses = Vec::new();
    for s in root.kids("group_state") {
        let Some(name) = s.attr("name").filter(|n| !n.is_empty()) else {
            continue;
        };
        let mut joints = Vec::new();
        for j in s.kids("joint") {
            let Some(jn) = j.attr("name").filter(|n| !n.is_empty()) else {
                continue;
            };
            let Some(val) = j
                .attr("value")
                .and_then(|v| v.trim().parse::<f64>().ok())
                .filter(|n| n.is_finite())
            else {
                continue;
            };
            joints.push((jn.to_string(), JsonVal::Num(val)));
        }
        poses.push(JsonVal::obj(vec![
            ("name", JsonVal::Str(name.into())),
            ("group", JsonVal::Str(s.attr("group").unwrap_or("").into())),
            ("joints", JsonVal::Obj(joints)),
        ]));
    }
    Some(JsonVal::obj(vec![
        ("robot", JsonVal::Str(root.attr("name").unwrap_or("").into())),
        ("poses", JsonVal::Arr(poses)),
    ]))
}

pub fn rpy_to_quat(r: f64, p: f64, y: f64) -> [f64; 4] {
    let (cr, sr) = ((r * 0.5).cos(), (r * 0.5).sin());
    let (cp, sp) = ((p * 0.5).cos(), (p * 0.5).sin());
    let (cy, sy) = ((y * 0.5).cos(), (y * 0.5).sin());
    [
        sr * cp * cy - cr * sp * sy,
        cr * sp * cy + sr * cp * sy,
        cr * cp * sy - sr * sp * cy,
        cr * cp * cy + sr * sp * sy,
    ]
}

fn collapse<'a>(parts: impl IntoIterator<Item = &'a str>) -> String {
    let mut out: Vec<&'a str> = Vec::new();
    for p in parts {
        if p.is_empty() || p == "." {
            continue;
        }
        if p == ".." {
            out.pop();
        } else {
            out.push(p);
        }
    }
    out.join("/")
}

fn strip_scheme(name: &str) -> Option<&str> {
    let lower = name.to_ascii_lowercase();
    for prefix in ["package://", "file://", "model://"] {
        if lower.starts_with(prefix) {
            let rest = &name[prefix.len()..];
            return Some(rest.strip_prefix('/').unwrap_or(rest));
        }
    }
    None
}

pub fn resolve_mesh_path(filename: &str, urdf_path: &str, paths: &[String]) -> Option<String> {
    let all: Vec<String> = paths.iter().map(|p| p.replace('\\', "/")).collect();
    let set: HashSet<&str> = all.iter().map(String::as_str).collect();
    let norm_name = filename.replace('\\', "/");
    let stripped = strip_scheme(&norm_name);
    if stripped.is_none() {
        let norm_urdf = urdf_path.replace('\\', "/");
        let dir_parts: Vec<&str> = norm_urdf
            .rsplit_once('/')
            .map(|(d, _)| d.split('/').collect())
            .unwrap_or_default();
        let joined = collapse(dir_parts.into_iter().chain(norm_name.split('/')));
        if set.contains(joined.as_str()) {
            return Some(joined);
        }
    }
    let tail_src = stripped.unwrap_or(&norm_name);
    let parts: Vec<&str> = tail_src
        .split('/')
        .filter(|s| !s.is_empty() && *s != ".")
        .collect();
    for k in 0..parts.len() {
        let tail = parts[k..].join("/");
        let suffix = format!("/{tail}");
        let mut hits: Vec<&String> = all
            .iter()
            .filter(|p| p.as_str() == tail || p.ends_with(&suffix))
            .collect();
        if !hits.is_empty() {
            hits.sort_by_key(|p| p.len());
            return Some(hits[0].clone());
        }
    }
    None
}
