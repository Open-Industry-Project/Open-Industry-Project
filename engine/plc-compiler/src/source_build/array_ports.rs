//! Compact arrays occupy one region. Only the cells selected at attachment
//! require individual views for signal transfers.
use super::{Field, Image, Scalar, source};
use std::collections::{BTreeSet, HashMap};

/// Binding and Watch share the same spelling for a signed array subscript.
pub fn array_index(text: &str) -> Option<i32> {
    if text.starts_with('+') || text.starts_with("-0") || (text.len() > 1 && text.starts_with('0'))
    {
        return None;
    }
    text.parse().ok()
}

fn declaration<'a>(names: &'a [String], marker: &str) -> Option<&'a str> {
    let id = marker
        .rsplit("::")
        .next()?
        .strip_prefix("OIP_BULK_")?
        .split('_')
        .next()?
        .parse::<usize>()
        .ok()?;
    names.get(id)?.strip_prefix('=')
}

/// A scalar leaf in a compact declaration. The suffix preserves subscript
/// groups (e.g. "[].History[,].Count") without expanding individual cells.
pub struct Column {
    pub suffix: String,
    /// Lower bound, upper bound and byte stride in declaration order.
    pub dimensions: Vec<(i32, i32, u32)>,
    pub offset: u32,
    pub scalar: Scalar,
    pub capacity: u16,
}

impl Column {
    /// Part ports expose scalar fields of a one-dimensional array.
    pub fn is_port(&self) -> bool {
        self.dimensions.len() == 1 && self.suffix.starts_with("[]")
    }
}

pub struct Columns<'a> {
    pub name: &'a str,
    pub lo: i32,
    pub hi: i32,
    pub stride: u32,
    pub fields: Vec<Column>,
}

// Read the compiler's own Shape::descriptor. Use the same layout planner as
// declarations so that a nested struct's tail padding counts only once.
fn columns(
    raw: &mut &str,
    suffix: &str,
    depth: usize,
    out: &mut Vec<Column>,
) -> Option<(u32, u32)> {
    if depth > 24 {
        return None;
    }
    if let Some(rest) = raw.strip_prefix("A|[") {
        let (bounds, element) = rest.split_once("]|")?;
        *raw = element;
        let mut shape = vec![3, 0, 0];
        let mut ranges = Vec::new();
        for bound in bounds.split(',') {
            let (lo, hi) = bound.split_once("..")?;
            let lo = lo.parse::<i32>().ok()?;
            let hi = hi.parse::<i32>().ok()?;
            shape.push(u32::try_from(i64::from(hi) - i64::from(lo) + 1).ok()?);
            ranges.push((lo, hi));
        }
        let path = format!("{suffix}[{}]", ",".repeat(ranges.len() - 1));
        let first = out.len();
        (shape[1], shape[2]) = columns(raw, &path, depth + 1, out)?;
        let layout = crate::layout::plan(&shape);
        let strides = layout.get(2..)?;
        for col in &mut out[first..] {
            col.dimensions.splice(
                ..0,
                ranges
                    .iter()
                    .zip(strides)
                    .map(|(&(lo, hi), &stride)| (lo, hi, stride)),
            );
        }
        return Some((layout[0], layout[1]));
    }
    if let Some(record) = raw.strip_prefix("S|") {
        *raw = record.split_once("|(")?.1;
        let mut shape = vec![2];
        let mut starts = Vec::new();
        loop {
            let (field, rest) = raw.split_once(':')?;
            *raw = rest;
            starts.push(out.len());
            let (size, align) = columns(raw, &format!("{suffix}.{field}"), depth + 1, out)?;
            shape.extend([size, align]);
            if let Some(rest) = raw.strip_prefix(')') {
                *raw = rest;
                break;
            }
            *raw = raw.strip_prefix(',')?;
        }
        starts.push(out.len());
        let layout = crate::layout::plan(&shape);
        for (range, offset) in starts.windows(2).zip(layout.get(2..)?) {
            for col in &mut out[range[0]..range[1]] {
                col.offset = col.offset.checked_add(*offset)?;
            }
        }
        return Some((layout[0], layout[1]));
    }
    let (token, rest) = raw.split_at(raw.find([',', ')']).unwrap_or(raw.len()));
    *raw = rest;
    let (name, limit) = match token.split_once('[') {
        Some((name, cap)) => (name, cap.strip_suffix(']')?.parse().ok()?),
        None => (token, 80),
    };
    let scalar = source::scalar(name)?;
    let layout = crate::layout::plan(&[1, scalar as u32, limit]);
    let &[size, align, cap] = layout.as_slice() else {
        return None;
    };
    out.push(Column {
        suffix: suffix.to_owned(),
        dimensions: Vec::new(),
        offset: 0,
        scalar,
        capacity: u16::try_from(cap).unwrap_or_default(),
    });
    Some((size, align))
}

fn leaves<'a>(names: &'a [String], marker: &str, bytes: u32) -> Option<(&'a str, Vec<Column>)> {
    let mut info = declaration(names, marker)?.splitn(4, ':');
    let name = info.next()?;
    let mut raw = info.nth(2)?;
    let mut fields = vec![];
    let (size, _) = columns(&mut raw, "", 0, &mut fields)?;
    (raw.is_empty() && size == bytes).then_some((name, fields))
}

fn array<'a>(names: &'a [String], marker: &str, bytes: u32) -> Option<Columns<'a>> {
    let (name, mut fields) = leaves(names, marker, bytes)?;
    fields.retain(Column::is_port);
    let &(lo, hi, stride) = fields.first()?.dimensions.first()?;
    for col in &mut fields {
        col.suffix.drain(..2);
    }
    Some(Columns {
        name,
        lo,
        hi,
        stride,
        fields,
    })
}

pub enum BulkShape {
    Scalar { scalar: Scalar, capacity: u16, size: u32 },
    Array { dims: Vec<(i32, i32, u32)>, elem: Box<Self>, size: u32 },
    Record { fields: Vec<(String, u32, Self)>, size: u32 },
}

fn parse_bulk_shape(raw: &mut &str, depth: usize) -> Option<(BulkShape, u32)> {
    if depth > 24 {
        return None;
    }
    if let Some(rest) = raw.strip_prefix("A|[") {
        let (bounds, element) = rest.split_once("]|")?;
        *raw = element;
        let mut shape = vec![3, 0, 0];
        let mut ranges = Vec::new();
        for bound in bounds.split(',') {
            let (lo, hi) = bound.split_once("..")?;
            let lo = lo.parse::<i32>().ok()?;
            let hi = hi.parse::<i32>().ok()?;
            shape.push(u32::try_from(i64::from(hi) - i64::from(lo) + 1).ok()?);
            ranges.push((lo, hi));
        }
        let (elem, align) = parse_bulk_shape(raw, depth + 1)?;
        let elem_size = match &elem {
            BulkShape::Scalar { size, .. }
            | BulkShape::Array { size, .. }
            | BulkShape::Record { size, .. } => *size,
        };
        shape[1] = elem_size;
        shape[2] = align;
        let layout = crate::layout::plan(&shape);
        let strides = layout.get(2..)?;
        let dims = ranges
            .into_iter()
            .zip(strides)
            .map(|((lo, hi), &stride)| (lo, hi, stride))
            .collect();
        return Some((
            BulkShape::Array {
                dims,
                elem: Box::new(elem),
                size: layout[0],
            },
            layout[1],
        ));
    }
    if let Some(record) = raw.strip_prefix("S|") {
        *raw = record.split_once("|(")?.1;
        let mut shape = vec![2];
        let mut items = Vec::new();
        loop {
            let (field, rest) = raw.split_once(':')?;
            *raw = rest;
            let (item, align) = parse_bulk_shape(raw, depth + 1)?;
            let size = match &item {
                BulkShape::Scalar { size, .. }
                | BulkShape::Array { size, .. }
                | BulkShape::Record { size, .. } => *size,
            };
            shape.extend([size, align]);
            items.push((field.to_owned(), item));
            if let Some(rest) = raw.strip_prefix(')') {
                *raw = rest;
                break;
            }
            *raw = raw.strip_prefix(',')?;
        }
        let layout = crate::layout::plan(&shape);
        let offsets = layout.get(2..)?;
        let fields = items
            .into_iter()
            .zip(offsets)
            .map(|((name, item), &off)| (name, off, item))
            .collect();
        return Some((
            BulkShape::Record {
                fields,
                size: layout[0],
            },
            layout[1],
        ));
    }
    let (token, rest) = raw.split_at(raw.find([',', ')']).unwrap_or(raw.len()));
    *raw = rest;
    let (name, limit) = match token.split_once('[') {
        Some((name, cap)) => (name, cap.strip_suffix(']')?.parse().ok()?),
        None => (token, 80),
    };
    let scalar = source::scalar(name)?;
    let layout = crate::layout::plan(&[1, scalar as u32, limit]);
    let &[size, align, cap] = layout.as_slice() else {
        return None;
    };
    Some((
        BulkShape::Scalar {
            scalar,
            capacity: u16::try_from(cap).unwrap_or_default(),
            size,
        },
        align,
    ))
}

impl Image {
    /// Logical tree shape of a compact declaration, preserving element strides and field offsets.
    pub fn bulk_shape(&self, field: &Field) -> Option<(&str, BulkShape)> {
        let (bytes, _) = field.bulk?;
        let mut info = declaration(&self.expansion.as_ref()?.names, &field.name)?.splitn(4, ':');
        let name = info.next()?;
        let mut raw = info.nth(2)?;
        let (shape, _) = parse_bulk_shape(&mut raw, 0)?;
        let size = match &shape {
            BulkShape::Scalar { size, .. }
            | BulkShape::Array { size, .. }
            | BulkShape::Record { size, .. } => *size,
        };
        (raw.is_empty() && size == bytes).then_some((name, shape))
    }

    /// Include the logical declaration in layout compatibility checks.
    /// Two different array bounds or element types can occupy equal space.
    pub fn compact_declaration(&self, field: &Field) -> Option<&str> {
        field.bulk?;
        declaration(&self.expansion.as_ref()?.names, &field.name)
    }

    pub fn compact_columns(&self, field: &Field) -> Option<Columns<'_>> {
        let (bytes, _) = field.bulk?;
        array(&self.expansion.as_ref()?.names, &field.name, bytes)
    }

    pub fn compact_leaves(&self, field: &Field) -> Option<(&str, Vec<Column>)> {
        let (bytes, _) = field.bulk?;
        leaves(&self.expansion.as_ref()?.names, &field.name, bytes)
    }

    /// Resolve a world host's scalar I/O without changing storage, code or the
    /// compact declarations shipped to the editor. Call once before binding.
    /// A missing list in a standalone controller publishes the complete
    /// declaration for that direction. An explicit empty list selects none.
    pub fn bind_array_ports<'a>(
        &mut self,
        ports: impl Iterator<Item = &'a str>,
        implicit: [bool; 2],
    ) -> Result<(), &'static str> {
        let Some(expansion) = &self.expansion else {
            return Ok(());
        };
        let mut slots = [1usize << 20; 4];
        let mut names = [32usize << 20; 4];
        let requested = std::cell::LazyCell::new(|| {
            let mut cells: HashMap<String, BTreeSet<i32>> = HashMap::new();
            for port in ports {
                let Some((name, path)) = port.rsplit_once('[') else {
                    continue;
                };
                let Some((index, suffix)) = path.split_once(']') else {
                    continue;
                };
                let Some(index) = array_index(index) else {
                    continue;
                };
                let base = name.rsplit(['.', ':']).next().unwrap_or_default();
                cells
                    .entry(format!("{base}[]{suffix}").to_ascii_uppercase())
                    .or_default()
                    .insert(index);
            }
            cells
        });
        for record in std::iter::once(&mut self.globals)
            .chain(std::iter::once(&mut self.main))
            .chain(&mut self.others)
        {
            let mut ports = Vec::new();
            for field in &mut record.fields {
                let Some((size, _)) = field.bulk else {
                    continue;
                };
                let section = usize::from(field.section & 3);
                let all = matches!(section, 1 | 2)
                    && implicit[section - 1]
                    && !field.hidden
                    && !field.private_member
                    && !field.constant;
                field.hidden = true;
                let Some(array) = array(&expansion.names, &field.name, size) else {
                    continue;
                };
                for col in array.fields {
                    const LIMIT: &str = "PLC array binding exceeds the slot or name budget";
                    let full = all && !col.scalar.is_wide_integer();
                    if full {
                        let n = (i64::from(array.hi) - i64::from(array.lo) + 1) as usize;
                        if n > slots[section]
                            || n > names[section] / (array.name.len() + col.suffix.len() + 3)
                        {
                            return Err(LIMIT);
                        }
                    }
                    let mut append = |index: i32| -> Result<(), &'static str> {
                        slots[section] = slots[section].checked_sub(1).ok_or(LIMIT)?;
                        let name = format!("{}[{index}]{}", array.name, col.suffix);
                        names[section] = names[section].checked_sub(name.len()).ok_or(LIMIT)?;
                        let mut cell = field.clone();
                        cell.name = name;
                        cell.offset += index.abs_diff(array.lo) * array.stride + col.offset;
                        cell.scalar = Some(col.scalar);
                        cell.capacity = col.capacity;
                        cell.bulk = None;
                        cell.hidden = false;
                        ports.push(cell);
                        Ok(())
                    };
                    if full {
                        for index in array.lo..=array.hi {
                            append(index)?;
                        }
                    } else {
                        let key = format!("{}[]{}", array.name, col.suffix).to_ascii_uppercase();
                        if let Some(indices) = requested.get(&key) {
                            for &index in indices.range(array.lo..=array.hi) {
                                append(index)?;
                            }
                        }
                    }
                }
            }
            record.fields.extend(ports);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use crate::Compiler;

    #[test]
    fn nested_leaves_share_the_port_layout_without_expanding_the_array() {
        let desc = "A|[-2147483648..-2147483549]|S|Cell|(Lead:BOOL,History:A|[-2..-1,4..6]|S|Point|(Flag:BOOL,Name:WSTRING[3],Count:DINT),Sensor:INT)";
        let names = [format!("=Cells:10400:4:{desc}")];
        let marker = "OIP_BULK_0_10400_4";
        let (name, fields) = super::leaves(&names, marker, 10400).unwrap();
        assert_eq!(name, "Cells");
        assert_eq!(fields.len(), 5);
        assert_eq!(fields[2].suffix, "[].History[,].Name");
        assert_eq!(fields[2].capacity, 3);
        assert_eq!(fields[2].offset, 6);
        assert_eq!(fields[3].offset, 16);
        assert_eq!(
            fields[3].dimensions,
            [(i32::MIN, i32::MIN + 99, 104), (-2, -1, 48), (4, 6, 16)]
        );
        let ports = super::array(&names, marker, 10400).unwrap();
        assert_eq!(ports.fields.len(), 2);
        assert_eq!(ports.fields[1].suffix, ".Sensor");
        assert_eq!(ports.fields[1].offset, 100);
        assert_eq!(ports.stride, 104);
        assert!(super::leaves(&names, marker, 10399).is_none());
    }

    #[test]
    fn explicit_ports_select_only_valid_cells_beyond_the_implicit_budget() {
        let text = "VAR_INPUT Rx : ARRAY[-1..1048576] OF BOOL; END_VAR";
        let compile = || {
            Compiler::default()
                .compile(&text.encode_utf16().collect::<Vec<_>>())
                .unwrap()
        };
        let mut full = compile();
        assert!(
            full.bind_array_ports(std::iter::empty(), [true, false])
                .is_err()
        );
        let mut image = compile();
        let selected = [
            "Rx[-1]",
            "Rx[+1]",
            "Rx[-0]",
            "Rx[]",
            "Rx[01]",
            "Rx[1048576]",
            "Rx[1048577]",
        ];
        image
            .bind_array_ports(selected.into_iter(), [false; 2])
            .unwrap();
        let names: Vec<_> = image
            .globals
            .fields
            .iter()
            .chain(&image.main.fields)
            .filter(|f| f.name.starts_with("Rx["))
            .map(|f| f.name.as_str())
            .collect();
        assert_eq!(names, ["Rx[-1]", "Rx[1048576]"]);
    }
}
