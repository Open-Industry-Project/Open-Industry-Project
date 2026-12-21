//! Initial values for individual block instances override the block's
//! declaration. Expand an array field in the same order as its layout.
use super::*;
impl Emit<'_> {
    pub(super) fn register_arrays(&mut self, name: &str, scope: &Scope) {
        let arrays = scope
            .places
            .iter()
            .filter_map(|(key, p)| {
                if let Form::Array { element, .. } = &p.ty.kind
                    && matches!(element.kind, Form::Atom(_))
                {
                    Some((key.clone(), p.leaves.clone()))
                } else {
                    None
                }
            })
            .collect();
        self.block_arrays.insert(name.to_owned(), arrays);
    }

    pub(super) fn initial(&self, raw: &str, value: Node) -> Option<String> {
        if !value.is(Kind::StructInit) {
            return self.doc.literal(value);
        }
        let arrays = self.block_arrays.get(raw)?;
        let mut fields = vec![];
        let mut budget = MAX_DOCUMENT;
        for &[key, id] in value.pairs() {
            let name = &self.doc.words[value.index(key)];
            let v = value.at(id);
            if v.is(Kind::ArrayInit) {
                let mut slots = arrays.get(&name.to_ascii_uppercase())?.clone();
                for &[repeat, elem] in v.pairs() {
                    if repeat == 0 {
                        return None;
                    }
                    let lit = self.doc.literal(v.at(elem))?;
                    budget = budget.checked_sub((lit.len() + 32).checked_mul(repeat as usize)?)?;
                    for _ in 0..repeat {
                        let slot = slots.next()?;
                        fields.push(format!("OIP_DATA_{slot}:={lit}"));
                    }
                }
                if !slots.is_empty() {
                    return None;
                }
            } else {
                if name.to_ascii_uppercase().starts_with("OIP_") {
                    return None;
                }
                let lit = self.doc.literal(v)?;
                if let Some(range) = self
                    .block_intervals
                    .get(raw)
                    .and_then(|m| m.get(&name.to_ascii_uppercase()))
                    && let Ok(val) = lit.replace('_', "").parse::<i128>()
                    && !(range.lo..=range.hi).contains(&val)
                {
                    crate::diagnostics::record_span(0, 1, 1, 1, false, || {
                        format!("{val} is outside {} ({}..{})", range.name, range.lo, range.hi)
                    });
                    return None;
                }
                fields.push(format!("{name}:={lit}"));
            }
        }
        Some(format!("({})", fields.join(",")))
    }
}

#[cfg(test)]
mod tests {
    fn image(text: &str) -> Option<crate::Image> {
        crate::Compiler::default().compile(&text.encode_utf16().collect::<Vec<_>>())
    }

    #[test]
    fn block_instances_have_separate_initial_values() {
        let src="FUNCTION_BLOCK Rate VAR_INPUT scale:INT:=2; END_VAR VAR n:DINT; END_VAR END_FUNCTION_BLOCK
            VAR a:Rate; b:Rate:=(scale:=5,n:=100); END_VAR";
        let im = image(src).unwrap();
        let start = im.base as usize;
        let bytes = &im.initial[start..];
        assert_eq!(bytes[0], 2);
        assert_eq!(bytes[8], 5);
        assert_eq!(bytes[12], 100);
        let shared = image(&src.replace("b:Rate", "b,c:Rate")).unwrap();
        let bytes = &shared.initial[shared.base as usize..];
        assert_eq!(&bytes[8..16], &bytes[16..24]);
        for change in ["scale:=5,scale:=7", "gain:=3", "scale:=40000", "n:=TRUE"] {
            assert!(
                image(&src.replace("scale:=5,n:=100", change)).is_none(),
                "{change}"
            );
        }
    }

    #[test]
    fn block_array_and_nested_instances_use_their_own_defaults() {
        let src="FUNCTION_BLOCK Scale VAR_INPUT gain:DINT:=2; END_VAR VAR limits:ARRAY[0..1] OF DINT; END_VAR END_FUNCTION_BLOCK
        TYPE Pair:STRUCT id:DINT; motor:Scale; END_STRUCT; END_TYPE
        VAR a:Scale:=(limits:=[3,4]); p:Pair:=(id:=9,motor:=(gain:=7)); bank:ARRAY[0..1] OF Scale:=[(gain:=3),(gain:=4)]; END_VAR";
        let im = image(src).unwrap();
        let values = im.initial[im.base as usize..]
            .as_chunks::<4>()
            .0
            .iter()
            .map(|x| i32::from_le_bytes(*x))
            .collect::<Vec<_>>();
        assert_eq!(values, [2, 3, 4, 9, 7, 0, 0, 3, 0, 0, 4, 0, 0]);
        assert!(image(&src.replace("[3,4]", "[3]")).is_none());
    }

    #[test]
    fn forward_types_keep_alias_and_member_initializers() {
        let src="TYPE Job:STRUCT stages:ARRAY[0..1] OF Mode; amounts:ARRAY[1..2] OF Amount; END_STRUCT; END_TYPE
          TYPE Mode:(Idle,Running:=10):=Running; Amount:INT:=5; END_TYPE VAR j:Job; END_VAR";
        let im = image(src).unwrap();
        assert_eq!(&im.initial[im.base as usize..], [10, 0, 10, 0, 5, 0, 5, 0]);
        assert!(image(&src.replace("Amount:INT:=5", "Amount:Job")).is_none());
    }
}
