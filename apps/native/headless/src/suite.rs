//! Project tests use a fresh world per run. Variants can only append events
//! to the base case, leaving its checks and simulation settings unchanged.
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
};

#[derive(Default)]
pub(super) struct Suite {
    pub project: bool,
    pub test: Option<PathBuf>,
    pub case: Option<usize>,
    pub experiment: Option<PathBuf>,
}

fn read(path: &Path) -> Result<Value, String> {
    let data = fs::read(path).map_err(|e| format!("{}: {e}", path.display()))?;
    serde_json::from_slice(data.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&data))
        .map_err(|e| format!("{}: {e}", path.display()))
}

impl Suite {
    pub fn requested(&self) -> bool {
        self.project || self.test.is_some() || self.case.is_some() || self.experiment.is_some()
    }

    pub fn run(self, project: oip_world::ProjectPlan) -> Result<(), String> {
        let mut tests = if let Some(path) = self.test {
            if self.case.is_some() {
                return Err("choose --test or --case".into());
            }
            vec![read(&path)?]
        } else {
            if project.tests().is_empty() {
                return Err("no tests found, supply --test FILE".into());
            }
            if let Some(index) = self.case {
                vec![project.case(index)?.clone()]
            } else {
                project.tests().to_vec()
            }
        };
        if let Some(path) = self.experiment {
            if tests.len() != 1 {
                return Err("select one base test with --case N or --test FILE".into());
            }
            let values = read(&path)?;
            let variants = values
                .as_array()
                .filter(|rows| !rows.is_empty())
                .ok_or("expected a non-empty array of variants")?;
            for variant in variants {
                tests.push(project.variant(&tests[0], variant)?);
            }
        }
        let mut results = Vec::new();
        for (i, spec) in tests.iter().enumerate() {
            let result = project
                .run(spec)
                .map_err(|e| format!("test {}: {e}", i + 1))?;
            results.push(result);
        }
        let failed = results.iter().filter(|r| r["ok"] != true).count();
        println!("{}", json!({"ok":failed==0,"tests":results}));
        if failed == 0 {
            Ok(())
        } else {
            Err(format!("{failed} failed project tests"))
        }
    }
}
