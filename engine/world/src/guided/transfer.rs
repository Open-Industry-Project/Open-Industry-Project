//! A standalone plan has no editor to supply live scene definitions on exit.
//! Keep just its referenced templates, shared across instances and checkpoints.
use crate::{SceneEdits, World, contact_scene};
use serde::Deserialize;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

#[derive(Deserialize)]
struct Binding {
    scene: Value,
    templates: Vec<Value>,
}

#[derive(Clone, Deserialize)]
#[serde(from = "Binding")]
pub(crate) struct Transfer(Arc<Binding>);

impl From<Binding> for Transfer {
    fn from(binding: Binding) -> Self {
        Self(Arc::new(binding))
    }
}

type Layout = (Value, HashMap<String, Value>);

impl Transfer {
    pub(super) fn layout(&self, hz: u32, skip: &HashSet<String>) -> (&Value, Option<Layout>) {
        let scene = &self.0.scene;
        (
            scene,
            contact_scene::transfer_layout(&self.0.templates, scene, hz, skip),
        )
    }
}

pub(crate) fn transfer_recipe(scene: &Value, templates: Value) -> Result<Value, String> {
    let used: HashSet<_> = scene["packages"]
        .as_array()
        .ok_or("Missing package identities")?
        .iter()
        .filter_map(|pkg| pkg["id"].as_str())
        .collect();
    let Value::Array(mut templates) = templates else {
        return Err("Missing conveyor catalog".into());
    };
    templates.retain(|row| row["id"].as_str().is_some_and(|id| used.contains(id)));
    let mut scene = scene.clone();
    // Poses are in world coordinates. The world keeps names and the parent
    // map through a transfer, so only physical rows affect the new layout.
    scene["parts"]
        .as_array_mut()
        .ok_or("Missing placements")?
        .retain_mut(|part| {
            if let Some(fields) = part.as_object_mut() {
                fields.remove("parent");
            }
            matches!(part["type"].as_str(), Some("part" | "building"))
        });
    let mut source = Value::Object(Default::default());
    source["scene"] = scene;
    source["templates"] = Value::Array(templates);
    Ok(source)
}

impl World {
    /// Editor recordings and sessions retain their own scene and catalog.
    pub(crate) fn step_scene(
        &mut self,
        scene: &Value,
        catalog: &[u8],
        edits: &mut Option<SceneEdits>,
    ) -> Result<(), String> {
        self.settle_scans()?;
        self.step_scene_after_scan(scene, catalog, edits)
    }

    pub(crate) fn step_scene_after_scan(
        &mut self,
        scene: &Value,
        catalog: &[u8],
        edits: &mut Option<SceneEdits>,
    ) -> Result<(), String> {
        self.step_after_scan()?;
        if self.guided_exit() {
            *edits = self.transfer_guided_to_contact(scene, catalog)?;
        }
        Ok(())
    }
}
