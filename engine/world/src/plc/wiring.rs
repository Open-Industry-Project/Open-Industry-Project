//! Bind controller-local links against this compilation's offsets. A replacement
//! controller must resolve the names again before the first task release.
use super::{Layout, TEXT, port_kind, text::Slot};
use oip_plc_compiler::{Field, PortBindings, Scalar};
use oip_runtime::plc_io;
use serde_json::Value;
use std::collections::HashSet;

impl<'a> Layout<'a> {
    fn endpoint(
        &self,
        names: &HashSet<&str>,
        name: &str,
        section: u8,
    ) -> Result<(u32, &'a Field, u32), String> {
        let &(offset, field) = self
            .fields
            .get(&name.to_ascii_uppercase())
            .filter(|(_, f)| {
                f.section == section && !f.constant && f.location.is_none() && names.contains(name)
            })
            .ok_or_else(|| format!("Invalid machine binding {name}"))?;
        let code = port_kind(field).ok_or_else(|| format!("Unsupported machine port {name}"))?;
        Ok((offset, field, code))
    }

    pub(super) fn wiring(&self, config: &Value) -> Result<Option<PortBindings>, String> {
        if config["links"].is_null() && config["parameters"].is_null() {
            return Ok(None);
        }
        let mut packet = vec![4];
        let mut targets = HashSet::new();
        // Link names must use the declaration's spelling. Index each direction once.
        let inputs = std::cell::LazyCell::new(|| self.inputs.iter().map(String::as_str).collect());
        let outputs =
            std::cell::LazyCell::new(|| self.outputs.iter().map(String::as_str).collect());
        let width = |code: u32| match code {
            0..=2 => 1u32,
            3..=4 => 2,
            5..=7 => 4,
            _ => 8,
        };
        if !config["links"].is_null() {
            for link in config["links"].as_array().ok_or("Invalid PLC links")? {
                let (src, out, _) = self.endpoint(
                    &outputs,
                    link["from"].as_str().ok_or("Missing link source")?,
                    2,
                )?;
                let (dst, input, code) = self.endpoint(
                    &inputs,
                    link["to"].as_str().ok_or("Missing link destination")?,
                    1,
                )?;
                if out.scalar != input.scalar || !targets.insert(dst) {
                    return Err("Invalid PLC link type or duplicate destination".into());
                }
                let bytes = if code == TEXT {
                    if input.capacity != out.capacity {
                        let flags = if input.scalar == Some(Scalar::Ustring) {
                            0xc000_0000
                        } else {
                            0x8000_0000
                        };
                        for word in [
                            dst,
                            src,
                            flags | u32::from(out.capacity),
                            u32::from(input.capacity),
                        ] {
                            packet.extend(word.to_le_bytes());
                        }
                        continue;
                    }
                    2 + 2 * u32::from(input.capacity)
                } else {
                    width(code)
                };
                for word in [dst, src, bytes] {
                    packet.extend(word.to_le_bytes());
                }
            }
        }
        if !config["parameters"].is_null() {
            for (name, value) in config["parameters"]
                .as_object()
                .ok_or("Invalid PLC parameters")?
            {
                let (dst, field, code) = self.endpoint(&inputs, name, 1)?;
                if code == TEXT {
                    let text = value
                        .as_str()
                        .ok_or_else(|| format!("Invalid machine parameter {name}"))?;
                    let mut literal = vec![0; 2 + 2 * usize::from(field.capacity)];
                    let size = Slot::new(0, field).write(&mut literal, text);
                    for word in [dst, 0, size as u32] {
                        packet.extend(word.to_le_bytes());
                    }
                    packet.extend_from_slice(&literal[..size]);
                    continue;
                }
                let number = match (code, value) {
                    (0, Value::Bool(b)) => f64::from(u8::from(*b)),
                    (1.., Value::Number(n)) => n.as_f64().ok_or("Invalid numeric parameter")?,
                    _ => return Err(format!("Invalid machine parameter {name}")),
                };
                let bytes = width(code);
                for word in [dst, 0, bytes] {
                    packet.extend(word.to_le_bytes());
                }
                let mut literal = [0; 8];
                plc_io::inputs(&mut literal, &[0, code, 0], &[2], &[number])?;
                packet.extend_from_slice(&literal[..bytes as usize]);
            }
        }
        PortBindings::read(&packet)
            .map(Some)
            .ok_or_else(|| "Invalid native machine bindings".into())
    }
}

#[cfg(test)]
mod tests {
    use super::super::{Plc, Tags};
    use serde_json::{Value, json};

    const SOURCE: &str = "TYPE Cell : STRUCT Enabled : BOOL; Count : DINT; END_STRUCT; END_TYPE
        PROGRAM Station
        VAR_INPUT Rx : ARRAY[-2..9999] OF Cell; END_VAR
        VAR_OUTPUT Tx : ARRAY[-2..9999] OF Cell; END_VAR
        END_PROGRAM
        CONFIGURATION C RESOURCE R ON PLC
        TASK Cycle(INTERVAL := T#10ms, PRIORITY := 1);
        PROGRAM Main WITH Cycle : Station;
        END_RESOURCE END_CONFIGURATION";

    #[test]
    fn signed_record_arrays_bind_machine_settings_and_links_without_part_tags() {
        let device = |name: &str| {
            json!({
                "controller":format!("$machine/{name}"),"machinePlc":name,"source":SOURCE,
                "instances":[name],"device":{"name":name,"bindings":[{"local":"Main","publicName":name}]}
            })
        };
        let mut left = device("Left");
        left["wired"] = json!({
            "links":[{"from":"Left.Tx[9999].Count","to":"Left.Rx[-2].Count"}],
            "parameters":{"Left.Rx[9998].Enabled":true}
        });
        let runs = [
            json!({"controller":null,"source":"","instances":[],
                "network":[{"from":"Left.Tx[9999].Count","to":"Right.Rx[-2].Count"}]}),
            left,
            device("Right"),
        ];
        let config = crate::scene::controller_for_runs(&runs, None, 100)
            .unwrap()
            .unwrap()
            .config;
        let mut group = super::super::Group::new(&config).unwrap();
        let mut out = Tags::new();
        let link = group.bind_watch("Right.Rx[-2].Count").unwrap();
        let setting = group.bind_watch("Left.Rx[9998].Enabled").unwrap();
        let local = group.bind_watch("Left.Rx[-2].Count").unwrap();
        let adjacent = group.bind_watch("Right.Rx[-1].Count").unwrap();
        group
            .command(
                &json!({"type":"writePlcVars","values":{"Left.Tx[9999].Count":53}}),
                &mut out,
            )
            .unwrap();
        group.scan(1, &Tags::new(), &mut out).unwrap();
        assert_eq!(group.read_watch(&setting), true);
        assert_eq!(group.read_watch(&local), json!(53.));
        assert_eq!(group.read_watch(&link), json!(0.));
        group.scan(2, &Tags::new(), &mut out).unwrap();
        assert_eq!(group.read_watch(&link), json!(53.));
        assert_eq!(group.read_watch(&adjacent), json!(0.));
    }

    #[test]
    fn compact_cells_resolve_links_and_parameters_without_scene_tags() {
        const PROGRAM: &str = "PROGRAM Station
            VAR_INPUT Rx : ARRAY[-1..65536] OF DINT; END_VAR
            VAR_OUTPUT Tx : ARRAY[-1..65536] OF DINT; END_VAR
            Tx[65536] := Rx[-1] + Rx[65536];
            END_PROGRAM
            CONFIGURATION C RESOURCE R ON PLC
            TASK Cycle(INTERVAL := T#10ms, PRIORITY := 1);
            PROGRAM Main WITH Cycle : Station;
            END_RESOURCE END_CONFIGURATION";
        let device = |name: &str, bias: i32| {
            json!({
                "controller":format!("$machine/{name}"), "machinePlc":name, "source":PROGRAM,
                "instances":[name], "device":{"name":name,"bindings":[{"local":"Main","publicName":name}]},
                "wired":{
                    "inputs":[], "outputs":[],
                    "parameters":{(format!("{name}.Rx[65536]")):bias}
                }
            })
        };
        let mut left = device("Left", 3);
        left["wired"]["links"] = json!([{"from":"Left.Tx[65536]","to":"Left.Rx[-1]"}]);
        let runs = [
            json!({"controller":null,"source":"","instances":[],
                "network":[{"from":"Left.Tx[65536]","to":"Right.Rx[-1]"}]}),
            left,
            device("Right", 7),
        ];
        let config = crate::scene::controller_for_runs(&runs, None, 100)
            .unwrap()
            .unwrap()
            .config;
        let mut group = super::super::Group::new(&config).unwrap();
        let left = group.bind_watch("Left.Tx[65536]").unwrap();
        let right = group.bind_watch("Right.Tx[65536]").unwrap();
        let adjacent = group.bind_watch("Right.Rx[65535]").unwrap();
        let mut out = Tags::new();
        for (step, a, b) in [(1, 3., 7.), (2, 6., 10.), (3, 9., 13.)] {
            group.scan(step, &Tags::new(), &mut out).unwrap();
            assert_eq!(group.read_watch(&left), json!(a));
            assert_eq!(group.read_watch(&right), json!(b));
            assert_eq!(group.read_watch(&adjacent), json!(0.));
        }
    }

    #[test]
    fn text_inputs_outputs_and_bindings_respect_the_destination_capacity() {
        let config = json!({
            "source": "VAR_INPUT WordIn : USTRING[5]; Count : INT; Prev : USTRING[3]; Setting : STRING[3]; END_VAR
                        VAR_OUTPUT Echo : USTRING[5]; Plus : INT; Last : USTRING[3]; CopyOut : STRING[3]; END_VAR
                        Echo := WordIn; Plus := Count + 1; Last := Prev; CopyOut := Setting;",
            "hz":100, "periodSec":0.01,
            "links":[{"from":"Echo","to":"Prev"}], "parameters":{"Setting":"abcdef"}
        });
        let mut plc = Plc::new(&config).unwrap();
        let mut out = Tags::new();
        let inputs =
            Tags::from_iter([("WordIn".into(), "aééé".into()), ("Count".into(), 2.into())]);
        plc.scan(&inputs, &mut out).unwrap();
        assert_eq!(out["Echo"], "aéé");
        assert_eq!(out["Plus"].as_f64(), Some(3.));
        assert_eq!(out["Last"], "");
        assert_eq!(out["CopyOut"], "abc");
        let snapshot = plc.frame(&out, true);
        assert_eq!(snapshot["inputs"]["WordIn"], "aééé");
        assert_eq!(snapshot["watch"]["WordIn"], "aéé");
        plc.scan(&inputs, &mut out).unwrap();
        assert_eq!(out["Last"], "aé");
        let echo = plc.outputs.names.iter().position(|n| n == "Echo").unwrap();
        assert_eq!(plc.offline_outputs()[echo], "");
        assert_eq!(plc.input_offline_value("WordIn").unwrap().0, 3);
    }

    #[test]
    fn independent_scalar_links_and_aliases_reach_the_last_controller_port() {
        const COUNT: usize = 10_001;
        let names = |prefix: &str| {
            (0..COUNT)
                .map(|i| format!("{prefix}{i}"))
                .collect::<Vec<_>>()
        };
        let inputs = names("Sensor");
        let outputs = names("Drive");
        let source = format!(
            "PROGRAM Bank
            VAR_INPUT {} : BOOL; END_VAR VAR_OUTPUT {} : BOOL; END_VAR
            Drive0 := TRUE; Drive10000 := Sensor10000; END_PROGRAM
            CONFIGURATION C RESOURCE R ON PLC TASK T(INTERVAL := T#10ms, PRIORITY := 1);
            PROGRAM Line WITH T : Bank; END_RESOURCE END_CONFIGURATION",
            inputs.join(","),
            outputs.join(",")
        );
        let aliases = inputs
            .iter()
            .chain(&outputs)
            .map(|name| (name.clone(), Value::String(format!("Line.{name}"))))
            .collect::<serde_json::Map<_, _>>();
        let links = inputs
            .iter()
            .zip(outputs.iter().rev())
            .map(|(to, from)| json!({"from":format!("Line.{from}"), "to":format!("Line.{to}")}))
            .collect::<Vec<_>>();
        let config = json!({"source":source,"inputs":inputs,"outputs":outputs,
            "aliases":aliases,"links":links,"hz":100,"periodSec":0.01});
        let mut plc = Plc::new(&config).unwrap();
        let mut out = Tags::new();
        plc.scan(&Tags::new(), &mut out).unwrap();
        assert_eq!(out.len(), COUNT);
        assert_eq!(out["Drive0"], true);
        assert_eq!(out["Drive10000"], false);
        plc.scan(&Tags::new(), &mut out).unwrap();
        assert_eq!(out["Drive10000"], true);
        assert_eq!(out["Drive9999"], false);
    }

    #[test]
    fn links_copy_previous_outputs_and_parameters_follow_inputs() {
        let mut config = json!({
            "source": "VAR_INPUT Last, Inc : DINT; END_VAR VAR_OUTPUT Count : DINT; END_VAR Count := Last + Inc;",
            "hz":100,"periodSec":0.01,
            "links":[{"from":"Count","to":"Last"}],"parameters":{"Inc":3}
        });
        let mut plc = Plc::new(&config).unwrap();
        let mut out = Tags::new();
        let inputs = Tags::from_iter([("Inc".into(), 100.into()), ("Last".into(), 20.into())]);
        plc.scan(&inputs, &mut out).unwrap();
        assert_eq!(out["Count"].as_f64(), Some(3.));
        plc.scan(&inputs, &mut out).unwrap();
        assert_eq!(out["Count"].as_f64(), Some(6.));
        config["links"][0]["from"] = "Inc".into();
        assert!(Plc::new(&config).is_err());
    }
}
