//! PLC audit and timing over the desktop worker's binary pipe. Only ST source
//! enters the compiler. A normal empty world owns the live Wasmtime instance.
use super::read_frame;
use crate::worker::send_frame;
use oip_plc_compiler::Compiler;
use oip_world::{World, compile_scene};
use serde_json::{Value, json};
use std::{io, time::Instant};

#[derive(Default)]
struct Probe {
    compiler: Compiler,
    plan: Option<Value>,
    world: Option<World>,
}

impl Probe {
    fn open(&mut self, source: &str, watch: Option<&Value>) -> Result<(), String> {
        self.world = None;
        if self.plan.is_none() {
            let catalog: Value =
                serde_json::from_slice(crate::CATALOG).map_err(|e| e.to_string())?;
            let scene =
                json!({"version":catalog["binding"]["scene"]["version"],"parts":[],"packages":[]});
            self.plan = Some(compile_scene(
                catalog,
                &json!({"scene":scene,"hz":100,"commands":[]}),
            )?);
        }
        let mut plan = self.plan.as_ref().unwrap().clone();
        plan["plc"] = json!({"source":source,"hz":100,"periodSec":0.01,"inputs":[],"outputs":[]});
        if let Some(size) = watch {
            plan["plc"]["watchSize"] = size.clone();
        }
        self.world = Some(World::from_plan(plan)?);
        Ok(())
    }

    fn request(&mut self, msg: &Value) -> Result<(Value, Vec<u8>), String> {
        let source = || msg["source"].as_str().ok_or("Missing ST source");
        let mut reply = json!({"type":"probe"});
        let mut bytes = Vec::new();
        match msg["type"].as_str() {
            Some("build") => {
                if msg["reset"] == true {
                    self.compiler = Compiler::default();
                }
                let mut fresh = (msg["fresh"] == true).then(Compiler::default);
                let compiler = fresh.as_mut().unwrap_or(&mut self.compiler);
                let start = Instant::now();
                let units: Vec<_> = source()?.encode_utf16().collect();
                bytes = compiler.build(&units);
                reply["ms"] = (start.elapsed().as_secs_f64() * 1000.).into();
                reply["length"] = bytes.len().into();
                if bytes.is_empty() {
                    reply["issues"] = json!(compiler.issues(&units));
                }
            }
            Some("held") => {
                let units: Vec<_> = source()?.encode_utf16().collect();
                bytes = self.compiler.held(&units, [0, 1, 2]);
            }
            Some("open") => self.open(source()?, msg.get("watchSize"))?,
            Some("scan" | "apply") => {
                let world = self.world.as_mut().ok_or("No active PLC")?;
                let start = Instant::now();
                if msg["type"] == "apply" && !world.apply_program(source()?, false)? {
                    return Err("Incompatible controller edit".into());
                }
                if let Some(values) = msg.get("writes") {
                    world.plc_command(&json!({"type":"writePlcVars","values":values}))?;
                }
                if let Some(forces) = msg.get("forces") {
                    world.plc_command(&json!({"type":"setForces","forces":forces}))?;
                }
                world.step()?;
                if let Err(error) = world.settle_scans() {
                    reply["fault"] = error.into();
                }
                reply["ms"] = (start.elapsed().as_secs_f64() * 1000.).into();
                reply["scans"] = world.scans().into();
            }
            _ => return Err("Unknown PLC probe request".into()),
        }
        Ok((reply, bytes))
    }
}

pub fn run() -> Result<(), String> {
    let mut stdin = io::stdin().lock();
    let mut probe = Probe::default();
    while let Some(bytes) = read_frame(&mut stdin).map_err(|e| e.to_string())? {
        let msg: Value = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
        match probe.request(&msg) {
            Ok((reply, _)) if matches!(msg["type"].as_str(), Some("scan" | "open")) => {
                let arenas = probe
                    .world
                    .as_ref()
                    .and_then(World::watch_arenas)
                    .unwrap_or_default();
                send_frame(&reply, &[], &arenas)?;
            }
            Ok((reply, bytes)) => send_frame(&reply, &[], &[&bytes])?,
            Err(error) => send_frame(&json!({"type":"probe","error":error}), &[], &[])?,
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn probes_the_resident_controller_across_a_change() {
        let mut probe = Probe::default();
        let source = "VAR count : DINT; END_VAR count := count + 1;";
        let (info, image) = probe
            .request(&json!({"type":"build","source":source}))
            .unwrap();
        assert_eq!(info["length"], image.len());
        assert_eq!(&image[..4], b"STC5");
        probe.open(source, Some(&json!(65536))).unwrap();
        let first = probe
            .request(&json!({"type":"scan","writes":{"count":6}}))
            .unwrap()
            .0;
        assert_eq!(first["scans"], 1);
        let (reply, _) = probe
            .request(&json!({"type":"apply", "source":source.replace("+ 1", "+ 2")}))
            .unwrap();
        assert_eq!(reply["scans"], 2);
        let world = probe.world.unwrap();
        assert_eq!(world.plc_watch("count").and_then(|v| v.as_f64()), Some(9.));
        assert_eq!(world.watch_arenas().unwrap()[0].len(), 65536);
    }
}
