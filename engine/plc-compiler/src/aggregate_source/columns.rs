//! A compact record array keeps the declared row layout, including padding.
//! Only a selected field gets an indexed operand in a compiled body.
use super::*;

pub(crate) struct Column<'a> {
    pub root: &'a str,
    pub scalar: crate::Scalar,
    pub offset: u32,
    pub stride: u32,
}

pub(crate) fn column(name: &str) -> Option<Column<'_>> {
    let (spec, root) = name.strip_prefix("OIP_COLUMN_")?.split_once("__")?;
    if !root.starts_with("OIP_BULK_") {
        return None;
    }
    let mut parts = spec.splitn(3, '_');
    Some(Column {
        root,
        offset: parts.next()?.parse().ok()?,
        stride: parts.next()?.parse().ok()?,
        scalar: source::scalar(parts.next()?)?,
    })
}

impl Shape<'_> {
    // Region loads use fixed-width scalar instructions. Retain individual
    // slots for fields that need initialization or text capacity checks.
    pub(super) fn numeric_record(&self) -> bool {
        let Form::Row(_, fields) = &self.kind else {
            return false;
        };
        !fields.is_empty()
            && fields.iter().all(|field| {
                field.init.is_none()
                    && match &field.ty.kind {
                        Form::Atom(raw) => {
                            field.ty.range.is_none()
                                && field.ty.size == field.ty.align
                                && source::scalar(raw).is_some()
                        }
                        Form::Row(..) => field.ty.numeric_record(),
                        _ => false,
                    }
            })
    }

    pub(super) fn visit_fields(
        &self,
        offset: u32,
        visit: &mut impl FnMut(u32, &str),
    ) -> Option<()> {
        match &self.kind {
            Form::Atom(raw) => visit(offset, raw),
            Form::Row(_, fields) => {
                for field in fields {
                    field
                        .ty
                        .visit_fields(offset.checked_add(field.offset)?, visit)?;
                }
            }
            _ => return None,
        }
        Some(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn array_of_records_uses_one_padded_region_per_bank() {
        let src =
            "TYPE Channel: STRUCT ready: BOOL; count: DINT; pressure: LREAL; END_STRUCT; END_TYPE
            VAR_INPUT sensors : ARRAY[-1..65536] OF Channel; END_VAR
            VAR_OUTPUT status : ARRAY[-1..65536] OF Channel; END_VAR
            VAR i : DINT; END_VAR
            i := 65536;
            status[i] := sensors[-1];
            status[i].count := status[i].count + sensors[i].count;
            status[-1].pressure := status[i].pressure;";
        let (text, names) = expand(src).unwrap();
        assert_eq!(names.len(), 2);
        assert!(text.len() < 4096);
        let mut image = crate::Compiler::default()
            .compile(&src.encode_utf16().collect::<Vec<_>>())
            .unwrap();
        let ports = image.array_ports();
        assert!(ports.compact);
        assert_eq!(ports.columns.len(), 6);
        let bound = [
            "sensors[-1].ready",
            "sensors[-1].count",
            "sensors[65536].count",
            "status[65536].pressure",
        ];
        image
            .bind_array_ports(bound.into_iter(), [false, false])
            .unwrap();
        let at = |name: &str| {
            image
                .main
                .fields
                .iter()
                .find(|f| f.name == name)
                .unwrap()
                .offset
        };
        assert_eq!(at(bound[1]) - at(bound[0]), 4);
        assert_eq!(at(bound[2]) - at(bound[1]), 65537 * 16);
        assert_eq!(at(bound[3]) - at(bound[0]), (2 * 65538 - 1) * 16 + 8);
    }

    #[test]
    fn record_members_and_copy_regions_keep_declared_types() {
        let src = "TYPE Zone: STRUCT Run:BOOL; Count:DINT; Speed:REAL; END_STRUCT; END_TYPE
            VAR a, b:ARRAY[0..169] OF Zone; i:INT; END_VAR
            FOR i:=0 TO 169 DO a[i].Run:=TRUE; a[i].Count:=a[i].Count+1; END_FOR;
            a[0].Speed := a[169].Speed; b[0]:=a[169];";
        let build =
            |s: &str| crate::Compiler::default().compile(&s.encode_utf16().collect::<Vec<_>>());
        let image = build(src).unwrap();
        assert_eq!(
            image
                .main
                .fields
                .iter()
                .filter(|f| f.bulk.is_some())
                .count(),
            2
        );
        assert!(build(&src.replace("a[i].Run:=TRUE", "a[i].Run:=a[i].Count")).is_none());
        assert!(build(&src.replace("a[i].Count+1", "a[i].Missing+1")).is_none());
        assert!(
            build(
                &src.replace("0..169", "0..65536")
                    .replace("b[0]:=a[169]", "b:=a")
            )
            .is_some()
        );
    }
}
