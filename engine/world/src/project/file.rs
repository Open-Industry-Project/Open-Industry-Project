//! A project run keeps its decoded catalog only until binding. The editor can
//! still send a live scene directly, without opening any project files.
mod sequence;
use crate::{Instance, instance::Prepared, trials};
use serde_json::{Value, json};
use std::collections::HashSet;
use std::sync::{Arc, OnceLock};

pub struct Project {
    catalog: Value,
    document: Value,
}

impl Project {
    fn read(
        catalog: &[u8],
        load: impl FnOnce(&HashSet<String>) -> Result<Value, String>,
    ) -> Result<Self, String> {
        // A standalone build without an embedded catalog can still validate
        // documents which contain their own complete library.
        let catalog: Value = if catalog.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(catalog).map_err(|e| format!("Invalid factory catalog: {e}"))?
        };
        let ids = catalog["binding"]["catalog"]["contact"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|pkg| pkg["id"].as_str().map(str::to_owned))
            .collect();
        let mut document = load(&ids)?;
        if let Some(tests) = document.get_mut("tests").and_then(Value::as_array_mut) {
            for (i, test) in tests.iter_mut().enumerate() {
                trials::validate(test).map_err(|e| format!("tests[{i}] {e}"))?;
            }
        }
        Ok(Self { catalog, document })
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub fn open(catalog: &[u8], path: impl AsRef<std::path::Path>) -> Result<Self, String> {
        Self::read(catalog, |ids| oip_project::open_for_run(path, ids))
    }

    /// Accept either an .oip archive or a flat JSON document.
    pub fn from_bytes(catalog: &[u8], bytes: Vec<u8>, limit: usize) -> Result<Self, String> {
        Self::read(catalog, |ids| {
            oip_project::open_bytes_for_run(bytes, limit, ids)
        })
    }

    pub fn from_document(catalog: &[u8], document: Value) -> Result<Self, String> {
        Self::read(catalog, |ids| oip_project::prepare(document, ids))
    }

    pub fn summary(&self) -> Value {
        let doc = &self.document;
        let len = |v: &Value| v.as_array().map_or(0, Vec::len);
        json!({"ok":true,"name":doc["name"],"version":doc["version"],"hz":oip_project::sim_hz(doc),
            "parts":len(&doc["scene"]["parts"]),"packages":len(&doc["packages"]),"tests":len(&doc["tests"])})
    }

    pub fn bind(mut self, program: Option<String>) -> Result<ProjectPlan, String> {
        if let Some(program) = program {
            self.document["stProgram"] = program.into();
        }
        let hz = oip_project::sim_hz(&self.document);
        let plan = super::bind(self.catalog, &self.document, hz)?;
        let tests = match self.document["tests"].take() {
            Value::Array(list) => list,
            _ => Vec::new(),
        };
        Ok(ProjectPlan {
            plan,
            tests,
            prepared: OnceLock::new(),
        })
    }
}

/// Live playback can consume the original bindings. Headless instances reuse
/// the decoded layout and controller images, including across saved tests.
pub struct ProjectPlan {
    plan: Value,
    tests: Vec<Value>,
    prepared: OnceLock<Result<Arc<Prepared>, String>>,
}

impl ProjectPlan {
    pub fn from_plan(plan: Value) -> Self {
        Self {
            plan,
            tests: Vec::new(),
            prepared: OnceLock::new(),
        }
    }
    pub fn into_plan(self) -> Value {
        self.plan
    }

    fn prepared(&self) -> Result<&Arc<Prepared>, String> {
        self.prepared
            .get_or_init(|| Prepared::decode(&self.plan).map(Arc::new))
            .as_ref()
            .map_err(Clone::clone)
    }

    pub fn start(&self) -> Result<Instance, String> {
        Instance::new(Arc::clone(self.prepared()?), false)
    }

    /// Track drives and one-second digests for frames and verified recordings.
    pub fn start_recorded(&self) -> Result<Instance, String> {
        Instance::new(Arc::clone(self.prepared()?), true)
    }

    pub(crate) fn trial(&self, test: &Value) -> Result<Value, String> {
        trials::run_bound(&self.plan, self.prepared()?, test, &Value::Null, false)
    }
    pub fn tests(&self) -> &[Value] {
        &self.tests
    }
    pub fn case(&self, index: usize) -> Result<&Value, String> {
        index
            .checked_sub(1)
            .and_then(|i| self.tests.get(i))
            .ok_or_else(|| "case starts at 1 and must name a saved test".into())
    }
    pub fn variant(&self, test: &Value, variant: &Value) -> Result<Value, String> {
        trials::variant(
            test,
            variant,
            self.plan["hz"].as_f64().ok_or("missing step rate")?,
        )
    }
    pub fn run(&self, test: &Value) -> Result<Value, String> {
        self.observe(test, &Value::Null)
    }

    /// Run with optional named or full traces and timed cargo snapshots.
    pub fn observe(&self, test: &Value, request: &Value) -> Result<Value, String> {
        let mut result = trials::run_bound(&self.plan, self.prepared()?, test, request, false)?;
        result["name"] = test["name"].clone();
        Ok(result)
    }

    /// Measure one independent run. A duration-only schedule can omit assertions.
    pub fn experiment(&self, spec: &Value, request: &Value) -> Result<Value, String> {
        let mut result = trials::run_bound(&self.plan, self.prepared()?, spec, request, true)?;
        result["name"] = spec["name"].clone();
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const CATALOG: &[u8] = include_bytes!("../../web/catalog.json");
    fn path(name: &str) -> std::path::PathBuf {
        std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../examples/projects")
            .join(name)
    }

    #[test]
    fn controller_only_projects_use_the_project_clock_and_record_without_devices() {
        let doc = json!({
            "version":9,"name":"PLC only","scene":{"version":4,"parts":[]},
            "simHz":100,"stScanMs":10,
            "stProgram":"VAR_OUTPUT Count : DINT; END_VAR Count := Count + 1;"
        });
        let project =
            Project::from_bytes(CATALOG, serde_json::to_vec(&doc).unwrap(), 1 << 20).unwrap();
        let plan = project.bind(None).unwrap();
        let mut run = plan.start_recorded().unwrap();
        assert!(run.world().is_guided());
        assert_eq!(run.world().frames().count(), 0);
        run.step(100).unwrap();
        assert_eq!(run.world().scans(), 99);
        assert_eq!(
            run.world().read_tags(&["Count"])["Count"].as_f64(),
            Some(99.)
        );
        assert_eq!(run.world().products(), 0);
        let replay = plan.replay(run.recording().unwrap()).unwrap();
        assert_eq!(
            replay.world().checkpoint().unwrap(),
            run.world().checkpoint().unwrap()
        );
    }

    #[test]
    fn folder_and_editor_snapshot_bind_the_same_machine_and_repeated_trials() {
        let source = path("jam-detect");
        let folder = Project::open(CATALOG, &source).unwrap();
        let mut bytes = vec![0xef, 0xbb, 0xbf];
        serde_json::to_writer(&mut bytes, &oip_project::load(&source).unwrap()).unwrap();
        let snapshot = Project::from_bytes(CATALOG, bytes, 1 << 20).unwrap();
        assert_eq!(snapshot.summary(), folder.summary());
        let a = folder.bind(None).unwrap();
        let b = snapshot.bind(None).unwrap();
        assert_eq!(a.tests().len(), 2);
        assert!(a.case(0).is_err());
        assert!(a.case(3).is_err());
        let result = a.run(a.case(1).unwrap()).unwrap();
        assert_eq!(result["ok"], true, "{result}");
        assert_eq!(b.run(b.case(1).unwrap()).unwrap(), result);
        assert_eq!(a.run(a.case(1).unwrap()).unwrap(), result);
    }

    #[test]
    fn duration_only_runs_measure_production_without_relaxing_saved_tests() {
        let plan = Project::open(CATALOG, path("jam-detect"))
            .unwrap()
            .bind(None)
            .unwrap();
        let test = plan.case(1).unwrap();
        let mut schedule = test.clone();
        schedule["checks"] = json!([]);
        assert!(plan.run(&schedule).unwrap_err().contains("non-empty"));
        let result = plan
            .experiment(&schedule, &json!({"trace":["Start"],"cargo":[3]}))
            .unwrap();
        assert_eq!(result["ok"], true);
        assert_eq!(result["checks"], json!([]));
        assert_eq!(result["report"]["rows"].as_array().unwrap().len(), 2);
        assert_eq!(result["traces"][0][0]["tag"], "Start");
        assert_eq!(result["cargo"].as_array().unwrap().len(), 1);
        let saved = plan.run(test).unwrap();
        assert_eq!(result["final"], saved["final"]);
        assert!(saved.get("production").is_none());
        let totals = &result["production"];
        assert!(totals["spawned"].as_u64().unwrap() > 0, "{totals}");
        assert_eq!(totals["completed"], 0);
        assert_eq!(totals["cycleSeconds"], 0.);
        schedule["checks"] = json!([{"at":0.5,"tag":"Missing","equals":true}]);
        assert_eq!(
            plan.experiment(&schedule, &Value::Null).unwrap()["ok"],
            false
        );
        schedule["checks"] = Value::Null;
        assert!(plan.experiment(&schedule, &Value::Null).is_err());
        for (seconds, at, message) in [
            (1., 0.999, "last simulated step"),
            (1e308, 0., "safe number"),
        ] {
            let late = json!({"duration":seconds,"checks":[],"inputs":[{"at":at,"tag":"Start","value":true}]});
            assert!(
                plan.experiment(&late, &Value::Null)
                    .unwrap_err()
                    .contains(message)
            );
        }
    }

    #[test]
    fn snapshots_keep_request_order_and_do_not_affect_the_result() {
        let plan = Project::open(CATALOG, path("jam-detect"))
            .unwrap()
            .bind(None)
            .unwrap();
        let test = plan.case(1).unwrap();
        let result = plan
            .observe(
                test,
                &json!({
                    "trace":"all", "cargo":[3.0, 0., 3.0, 15.]
                }),
            )
            .unwrap();
        assert_eq!(result["final"], plan.run(test).unwrap()["final"]);
        assert_eq!(result["cargoMissed"], json!([15.]));
        let rows = result["cargo"].as_array().unwrap();
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0]["t"], 1. / 60.);
        assert_eq!(rows[1], rows[2]);
        let body = &rows[1]["bodies"][0];
        assert!(body["vel"].is_array(), "{body}");
        assert!(body["touching"].is_array(), "{body}");
        let traces = result["traces"][0].as_array().unwrap();
        assert!(traces.iter().any(|t| t["tag"] == "Blocked.Q"));
        assert!(!traces.iter().any(|t| t["tag"] == "Blocked.IN"));
        let start = traces.iter().find(|t| t["tag"] == "Start").unwrap();
        assert_eq!(start["start"], false);
        assert_eq!(start["changes"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn motion_outputs_are_listed_and_named_traces_can_read_the_inputs() {
        let plan = Project::open(CATALOG, path("gantry-motion"))
            .unwrap()
            .bind(None)
            .unwrap();
        let spec = json!({"duration":0.1,"checks":[{"always":true,"tag":"Fault","equals":false}]});
        let all = plan.observe(&spec, &json!({"trace":"all"})).unwrap();
        let traces = all["traces"][0].as_array().unwrap();
        assert!(traces.iter().any(|t| t["tag"] == "MoveX.Done"));
        assert!(
            !traces
                .iter()
                .any(|t| t["tag"] == "MoveX.Execute" || t["tag"] == "AxX.Kernel.CMDID")
        );
        let named = plan
            .observe(&spec, &json!({"trace":["MoveX.Execute"]}))
            .unwrap();
        assert_eq!(named["traces"][0][0]["tag"], "MoveX.Execute");
    }

    #[test]
    fn jam_sequence_observes_the_drives_before_motion_and_finishes_recent_drops() {
        let plan = Project::open(CATALOG, path("jam-detect"))
            .unwrap()
            .bind(None)
            .unwrap();
        let result = plan.run(plan.case(2).unwrap()).unwrap();
        let facts = result["facts"].as_array().unwrap();
        let events: Vec<_> = facts
            .iter()
            .map(|f| json!([f["kind"], f["cargo"], f["t"], f["part"]]))
            .collect();
        assert_eq!(
            events,
            [
                json!(["stalled", 2, 8.2, "belt"]),
                json!(["tipped", 1, 14.6, "infeed"]),
                json!(["dropped", 1, 881. / 60., "infeed"]),
                // This contact is less than the 250 ms confirmation window before stop.
                json!(["dropped", 2, 15.4, "infeed"]),
            ]
        );
        assert_eq!(facts[0]["duration"], 2.25);
        assert_eq!(
            facts[0]["message"],
            "box 2 sat still on 'Belt' (belt) while it ran (speed 1.00) for 2.3 s"
        );
        assert_eq!(facts[1]["product"], "oip.box");
        assert_eq!(
            facts[1]["message"],
            "box 1 tipped past 40 degrees at x 4.62 z 0.00"
        );
        assert_eq!(
            facts[2]["message"],
            "box 1 fell to the floor at x 4.72 z 0.00 from 0.73 m, from 'Infeed' (infeed) (over no conveyor)"
        );
    }

    #[test]
    fn scene_hierarchy_does_not_change_lane_solver_or_placements() {
        let source = path("jam-detect");
        let flat = Project::open(CATALOG, &source).unwrap().bind(None).unwrap();
        let mut grouped = Project::open(CATALOG, &source).unwrap();
        let parts = grouped.document["scene"]["parts"].as_array_mut().unwrap();
        parts[0]["parent"] = "cell".into();
        parts[2]["parent"] = "belt".into();
        parts.push(json!({"type":"group","id":"cell","position":[5,2,8],"rotationY":1.}));
        let mut bound = grouped.bind(None).unwrap();
        assert!(bound.plan["guided"].is_object());
        assert_eq!(
            bound.plan.as_object_mut().unwrap().remove("parents"),
            Some(json!({"belt":"cell","eye":"belt"}))
        );
        assert_eq!(
            bound.plan["partNames"]
                .as_object_mut()
                .unwrap()
                .remove("cell"),
            Some(json!("Group"))
        );
        assert_eq!(bound.plan, flat.plan);
    }

    #[test]
    fn grouped_machine_archive_keeps_world_poses_and_device_controls() {
        let source = include_bytes!("../../../../examples/machines/CartonTransfer.oip");
        let project = Project::from_bytes(CATALOG, source.to_vec(), 1 << 20).unwrap();
        let bound = project.bind(None).unwrap();
        assert_eq!(bound.plan["parents"]["pt_1"], "grp_1");
        assert_eq!(bound.plan["parents"]["pt_6"], "grp_2");
        assert_eq!(
            bound.plan["cargo"]["feeds"][0]["pos"],
            json!([0.45, 1.25, 0.])
        );
        assert_eq!(bound.tests().len(), 2);
        for case in bound.tests() {
            let result = bound.run(case).unwrap();
            assert_eq!(result["ok"], true, "{result}");
        }
    }

    #[test]
    fn validation_preserves_javascript_but_simulation_requires_the_sandbox() {
        let mut source = oip_project::load(path("start-stop-motor")).unwrap();
        source["packages"][0]["behavior"] = "definePart({step(ctx) {}})".into();
        let bytes = serde_json::to_vec(&source).unwrap();
        let doc = Project::from_bytes(CATALOG, bytes, 1 << 20).unwrap();
        assert_eq!(doc.summary()["tests"], 4);
        let Err(reason) = doc.bind(None) else {
            panic!("ran a JavaScript part")
        };
        assert!(reason.contains("sandbox"), "{reason}");
    }
}
