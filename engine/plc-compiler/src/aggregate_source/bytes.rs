//! After shape checking, lower byte transfers into reads and writes of
//! the same scalar leaves used by regular indexed expressions.
use super::*;

fn byte_array(place: &Place) -> Option<()> {
    let Form::Array { dims, element, .. } = &place.ty.kind else {
        return None;
    };
    if dims.len() != 1
        || !matches!(&element.kind,Form::Atom(t) if t=="BYTE")
        || place.leaves.len() > 255
    {
        return None;
    }
    Some(())
}
fn argument(d: &Document, i: usize) -> Option<(Range<usize>, usize)> {
    let (mut args, end) = open::arguments(d, i)?;
    if args.len() != 1 {
        return None;
    }
    let mut arg = args.pop()?;
    if d.words.get(arg.start + 1)? == ":=" {
        if d.key(arg.start) != "IN" {
            return None;
        }
        arg.start += 2;
    }
    (!arg.is_empty()).then_some((arg, end))
}
impl Emit<'_> {
    pub(super) fn decode_bytes(&mut self, env: &Environment, i: usize) -> Option<usize> {
        let d = self.doc;
        let name = d.key(i);
        let ty = name.strip_prefix("ARRAY_OF_BYTE_TO_")?;
        if !matches!(ty, "STRING" | "WSTRING" | "USTRING") {
            return None;
        }
        let (arg, end) = argument(d, i)?;
        let (array, prefix, next) = env.resolve(d, arg.start)?;
        if next != arg.end || !prefix.is_empty() {
            return None;
        }
        byte_array(&array)?;
        self.text.push_str(&format!("OIP_FN_BYTES_{ty}("));
        for (n, j) in array.leaves.enumerate() {
            self.budget = self.budget.checked_sub(32)?;
            if n > 0 {
                self.text.push(',');
            }
            self.text.push_str(&format!("OIP_DATA_{j}"));
        }
        self.text.push_str(") ");
        Some(end)
    }

    pub(super) fn encode_bytes(&mut self, place: Place, i: usize) -> Option<usize> {
        let d = self.doc;
        let name = d.key(i);
        let ty = name.strip_suffix("_TO_ARRAY_OF_BYTE")?;
        if !matches!(ty, "STRING" | "WSTRING" | "USTRING") {
            return None;
        }
        byte_array(&place)?;
        let (arg, end) = argument(d, i)?;
        if d.words.get(end)? != ";" {
            return None;
        }
        let raw = d.words.get(arg)?.join(" ");
        let len = place.leaves.len();
        self.budget = self.budget.checked_sub(raw.len() + 80 + 32 * len)?;
        self.text.push_str(&format!(
            "OIP_DATA_{} := OIP_FN_BYTE_{ty}_{len}({raw}",
            place.leaves.start
        ));
        for j in place.leaves {
            self.text.push_str(&format!(",OIP_DATA_{j}"));
        }
        self.text.push_str("); ");
        Some(end + 1)
    }
}
