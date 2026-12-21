//! Bind the compiled controller's public names once at attachment. Private
//! names are scoped to a device even when two devices run identical code.
use oip_plc_compiler::Image;
use serde::Deserialize;
use serde_json::Value;
use std::collections::{HashMap, HashSet};

#[derive(Deserialize)]
struct Device {
    name: String,
    bindings: Vec<Binding>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Binding {
    local: String,
    public_name: String,
}

/// Only the names used by ports, watches and writes change. The program
/// module and its private memory still use the device's own layout.
pub(crate) fn bind_device(image: &mut Image, device: &Value) -> Result<(), String> {
    if device.is_null() {
        return Ok(());
    }
    let Device { name, bindings } =
        serde_json::from_value(device.clone()).map_err(|_| "Invalid PLC device bindings")?;
    if name.is_empty() || name.contains("::") {
        return Err("Invalid PLC device name".into());
    }
    let mut public = HashSet::new();
    let mut local = HashMap::new();
    for b in bindings {
        if b.public_name.is_empty()
            || b.public_name.contains("::")
            || !public.insert(b.public_name.to_ascii_uppercase())
            || local.insert(b.local, b.public_name).is_some()
        {
            return Err("Invalid or duplicate PLC device binding".into());
        }
    }
    let qualify = |key: &str| format!("{name}::{key}");
    for field in &mut image.globals.fields {
        field.name = qualify(&field.name);
    }
    if let Some(schedule) = &mut image.schedule {
        for instance in &mut schedule.instances {
            instance.name = local
                .remove(&instance.name)
                .unwrap_or_else(|| qualify(&instance.name));
        }
    }
    if image.schedule.is_none() || image.main.name.is_empty() {
        for field in &mut image.main.fields {
            field.name = qualify(&field.name);
        }
    }
    for record in std::iter::once(&mut image.globals)
        .chain(std::iter::once(&mut image.main))
        .chain(&mut image.others)
    {
        for field in &mut record.fields {
            if let Some(location) = &mut field.location {
                *location = qualify(location);
            }
        }
    }
    if !local.is_empty() {
        return Err("Unknown PLC device instance".into());
    }
    Ok(())
}
