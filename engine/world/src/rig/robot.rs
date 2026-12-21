//! Complete a controller's slot or line request inside the current scan.
//! The static packet uses the same joint order, tool and units as the editor.
use super::{Value, decode};
use oip_robot::{Forward, path::offset, plan_into};
use std::collections::HashMap;

#[derive(Clone)]
pub(super) struct Solver {
    n: usize,
    links: usize,
    template: Vec<f64>,
    pattern: Option<[f64; 7]>,
    cache: HashMap<Vec<u64>, Answer>,
}

#[derive(Clone)]
struct Answer {
    data: Vec<f64>,
    length: f64,
}

impl Solver {
    pub(super) fn new(v: &Value, n: usize) -> Result<Option<Self>, String> {
        if v.is_null() {
            return Ok(None);
        }
        let template = decode(&v["data"])?;
        let links = v["links"].as_u64().ok_or("Missing robot solver links")? as usize;
        let rig = template
            .get(21 + 7 * n..)
            .ok_or("Truncated robot solver plan")?;
        Forward::new(rig, links, 0, n, template[1]).ok_or("Invalid robot solver plan")?;
        let pattern = serde_json::from_value(v["pattern"].clone()).map_err(|e| e.to_string())?;
        Ok(Some(Self {
            n,
            links,
            template,
            pattern,
            cache: HashMap::new(),
        }))
    }

    pub(super) fn solve(&mut self, request: &[f64]) -> (&[f64], f64) {
        let key: Vec<_> = request.iter().map(|v| v.to_bits()).collect();
        if !self.cache.contains_key(&key) {
            let answer = self.plan(request).unwrap_or(Answer {
                data: vec![],
                length: -2.,
            });
            if self.cache.len() >= 256 {
                self.cache.clear();
            }
            self.cache.insert(key.clone(), answer);
        }
        let answer = &self.cache[&key];
        (&answer.data, answer.length)
    }

    fn plan(&self, request: &[f64]) -> Option<Answer> {
        let (mode, target, rows) = match request {
            [1., index, row @ ..] if row.len() == self.n => {
                let [slots, nx, nz, dx, dz, dy, turn] = self.pattern?;
                if index.fract() != 0. || *index < 0. || *index >= slots {
                    return None;
                }
                (4, offset(*index, [nx, nz, dx, dz, dy, turn]), row)
            }
            [2., rows @ ..] if rows.len() == 2 * self.n => (5, [0.; 3], rows),
            _ => return None,
        };
        let (header, rig) = self.template.split_at(21 + 7 * self.n);
        let mut input = Vec::with_capacity(self.template.len() + rows.len());
        input.extend_from_slice(header);
        input[2..5].copy_from_slice(&target);
        input.extend_from_slice(rows);
        input.extend_from_slice(rig);
        let mut result = Vec::new();
        if !plan_into(&input, &mut result, mode, self.n, self.links, 0) {
            return None;
        }

        // Match robotPattern.ts's IK_REACHED and robotLine.ts's failure codes.
        match result.as_slice() {
            [miss, turn, _, row @ ..]
                if mode == 4 && *miss < 0.002 && *turn < std::f64::consts::PI / 180. =>
            {
                Some(Answer {
                    data: row.to_vec(),
                    length: -1.,
                })
            }
            [length, ..] if mode == 5 && *length >= 0. => {
                let length = result.remove(0);
                Some(Answer {
                    data: result,
                    length,
                })
            }
            _ => None,
        }
    }
}
