//! The editor, world binder and native program worker use the same array
//! columns. One column represents every element of a scalar or record field.
use super::{Field, Image, Scalar, source};
use std::collections::{HashMap, HashSet};

/// The editor exposes a one-dimensional array by element, including
/// scalar fields beneath each record. The compiler may flatten short arrays.
pub fn array_element(field: &Field) -> bool {
    field.name.split_once('[').is_some_and(|(base, tail)| {
        !field.private_member && !base.contains('.') && !tail.contains(['[', ','])
    })
}

/// A part binds an array by its base name. An ordinary global reserves
/// that name even when the instance has different bounds or record fields.
#[derive(Clone, Default)]
pub struct SharedArrayRoots(HashSet<String>);

impl SharedArrayRoots {
    pub fn new(image: &Image) -> Self {
        let mut roots = Self::default();
        if image.globals.fields.is_empty()
            || image
                .schedule
                .as_ref()
                .is_none_or(|s| s.instances.len() != 1)
        {
            return roots;
        }
        let mut previous = None;
        for field in &image.globals.fields {
            if field.constant
                || field.location.is_some()
                || field.private_member
                || field.section > 6
            {
                continue;
            }
            let name = if let Some(desc) = image.compact_declaration(field) {
                desc.split(':').next().unwrap()
            } else if field.hidden {
                continue;
            } else if array_element(field) {
                field.name.split_once('[').unwrap().0
            } else {
                &field.name
            };
            if previous != Some(name) {
                roots.0.insert(name.to_ascii_uppercase());
                previous = Some(name);
            }
        }
        roots
    }

    pub fn shadows(&self, bare: &str) -> bool {
        !self.0.is_empty()
            && bare
                .split_once('[')
                .is_some_and(|(base, _)| self.contains(base))
    }

    fn contains(&self, base: &str) -> bool {
        !self.0.is_empty() && self.0.contains(&base.to_ascii_uppercase())
    }
}

#[derive(Debug, PartialEq, Eq)]
pub struct ArrayPort {
    pub name: String,
    pub alias: Option<String>,
    pub suffix: String,
    pub scalar: Scalar,
    pub lo: i32,
    pub hi: i32,
    /// Local, input and output use section codes 0, 1 and 2.
    pub direction: u8,
}

#[derive(Default)]
pub struct ArrayPorts {
    pub columns: Vec<ArrayPort>,
    /// Includes private or multidimensional bulk data with no public columns.
    pub compact: bool,
}

impl Image {
    /// Derive the port list once at binding. Most programs have no lowered
    /// names and need no extra declaration walk.
    pub fn array_ports(&self) -> ArrayPorts {
        let mut ports = ArrayPorts::default();
        if self.expansion.as_ref().is_none_or(|e| e.names.is_empty()) {
            return ports;
        }
        let mut add = |fields: &[Field],
                       prefix: &str,
                       roots: Option<&SharedArrayRoots>,
                       section: fn(u8) -> bool| {
            let mut index = HashMap::<(&str, &str), usize>::new();
            for f in fields {
                if !section(f.section) {
                    continue;
                }
                ports.compact |= f.bulk.is_some();
                if f.hidden || f.constant || f.location.is_some() || f.private_member {
                    continue;
                }
                let dir = f.section & 3;
                let column =
                    |base: &str, suffix: &str, scalar: Scalar, lo: i32, hi: i32| ArrayPort {
                        name: format!("{prefix}{base}"),
                        alias: roots.filter(|r| !r.contains(base)).map(|_| base.to_owned()),
                        suffix: suffix.to_owned(),
                        scalar,
                        lo,
                        hi,
                        direction: if dir == source::GLOBAL { 0 } else { dir },
                    };
                if let Some(array) = self.compact_columns(f) {
                    if array.name.contains(['.', '[']) {
                        continue;
                    }
                    for field in array.fields {
                        if !field.scalar.is_wide_integer() {
                            ports.columns.push(column(
                                array.name,
                                &field.suffix,
                                field.scalar,
                                array.lo,
                                array.hi,
                            ));
                        }
                    }
                    continue;
                }
                let Some(scalar) = f.scalar else { continue };
                if scalar.is_wide_integer() || !array_element(f) {
                    continue;
                }
                let Some((base, path)) = f.name.split_once('[') else {
                    continue;
                };
                let Some((subscript, suffix)) = path.split_once(']') else {
                    continue;
                };
                let Ok(i) = subscript.parse::<i32>() else {
                    continue;
                };
                // Borrow keys from the image. A flattened 10k bank needs
                // just one owned name, independent of the element count.
                let entry = index.entry((base, suffix)).or_insert_with(|| {
                    ports.columns.push(column(base, suffix, scalar, i, i));
                    ports.columns.len() - 1
                });
                ports.columns[*entry].hi = i;
            }
        };
        if let Some(schedule) = &self.schedule {
            add(&self.globals.fields, "", None, |s| (4..=6).contains(&s));
            add(&self.globals.fields, "", None, |s| s <= 3);
            let roots = (schedule.instances.len() == 1).then(|| SharedArrayRoots::new(self));
            for inst in &schedule.instances {
                let record = if inst.program == 0 {
                    &self.main
                } else {
                    &self.others[inst.program - 1]
                };
                if !record.name.is_empty() {
                    add(
                        &record.fields,
                        &format!("{}.", inst.name),
                        roots.as_ref(),
                        |s| s <= 6,
                    );
                }
            }
        } else {
            add(&self.globals.fields, "", None, |s| s <= 6);
            add(&self.main.fields, "", None, |s| s <= 6);
        }
        ports
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Compiler;

    fn ports(text: &str) -> ArrayPorts {
        Compiler::default()
            .compile(&text.encode_utf16().collect::<Vec<_>>())
            .unwrap()
            .array_ports()
    }

    #[test]
    fn flattened_and_bulk_records_expose_the_same_columns() {
        for hi in [2, 9999] {
            let p = ports(&format!(
                "TYPE Pair : STRUCT Ready : BOOL; Speed : REAL; END_STRUCT END_TYPE
                VAR Lines : ARRAY[-1..{hi}] OF Pair; END_VAR"
            ));
            assert_eq!(p.compact, hi == 9999);
            assert_eq!(p.columns.len(), 2);
            for (field, (suffix, scalar)) in p
                .columns
                .iter()
                .zip([(".Ready", Scalar::Bool), (".Speed", Scalar::Real)])
            {
                assert_eq!(field.name, "Lines");
                assert_eq!(field.suffix, suffix);
                assert_eq!(field.scalar, scalar);
                assert_eq!((field.lo, field.hi), (-1, hi));
                assert_eq!(field.alias, None);
            }
        }
    }

    #[test]
    fn instance_aliases_and_order_respect_shared_names() {
        let p = ports(
            "VAR_GLOBAL Lamp : BOOL; END_VAR
              PROGRAM Cell
              VAR_INPUT Lamp : ARRAY[-8..-1] OF BOOL; END_VAR
              VAR_OUTPUT Readings : ARRAY[0..9999] OF DINT; END_VAR
              VAR Values : ARRAY[1..3] OF LINT; END_VAR
              END_PROGRAM
              CONFIGURATION Config
                RESOURCE Cpu ON Device
                  PROGRAM Station : Cell;
                END_RESOURCE
              END_CONFIGURATION",
        );
        assert_eq!(p.columns.len(), 2);
        let light = &p.columns[0];
        assert_eq!(
            (&*light.name, &light.alias, light.direction),
            ("Station.Lamp", &None, 1)
        );
        let readings = &p.columns[1];
        assert_eq!(
            (
                &*readings.name,
                readings.alias.as_deref(),
                readings.direction
            ),
            ("Station.Readings", Some("Readings"), 2)
        );
    }
}
