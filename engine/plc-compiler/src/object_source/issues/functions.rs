//! Unknown calls in a template are diagnosed for each concrete type that
//! reaches the call. Nested argument errors suppress errors on the parent.
use super::*;

impl Issues<'_> {
    pub(super) fn functions(&self) -> Option<Vec<Diagnostic>> {
        let d = self.d;
        if d.key(0) != "FUNCTION"
            || d.key(2) != ":"
            || d.keys.iter().filter(|k| k.as_str() == "FUNCTION").count() != 1
        {
            return None;
        }
        let end = d.keys.iter().position(|k| k == "END_FUNCTION")?;
        let family = d.key(3);
        let mask = crate::function_source::members(family);
        if mask.is_none() && source::scalar(family).is_none() {
            return None;
        }
        let mut calls = Vec::new();
        let mut stack = Vec::new();
        let mut missing = HashSet::new();
        let mut types = Vec::new();
        let mut inside = false;
        let mut variables = HashSet::new();
        for n in 4..d.keys.len() - 1 {
            let word = d.key(n);
            if word == "FUNCTION_BLOCK" {
                inside = true;
            }
            if word == "END_FUNCTION_BLOCK" {
                inside = false;
            }
            if d.key(n + 1) == ":" {
                variables.insert(word);
            }
            if word == "(" {
                stack.push(n);
            } else if word == ")" {
                let first = stack.pop()?;
                if d.kinds[first - 1] != lexer::IDENT || d.key(first - 2) == "." {
                    continue;
                }
                let key = d.key(first - 1);
                if key == d.key(1)
                    && first > end
                    && let Some(mask) = mask
                {
                    if n != first + 2 || d.kinds[first + 1] != lexer::NUM {
                        return None;
                    }
                    let literal = d.key(first + 1);
                    let ty = if let Some((prefix, _)) = literal.split_once('#') {
                        source::scalar(prefix)?
                    } else if literal.contains(['.', 'E']) {
                        crate::Scalar::Real
                    } else if literal.parse::<i16>().is_ok() {
                        crate::Scalar::Int
                    } else {
                        return None;
                    };
                    if mask & (1u32 << ty as u32) == 0 {
                        return None;
                    }
                    if !types.contains(&ty) {
                        types.push(ty);
                    }
                    continue;
                }
                if key == d.key(1)
                    || crate::function_source::reserved(key)
                    || variables.contains(key)
                    || matches!(key, "REF" | "SUPER" | "THIS")
                    || first > end && !inside
                {
                    continue;
                }
                if !missing.contains(&first) {
                    calls.push(first - 1);
                }
                if let Some(&outer) = stack.last() {
                    missing.insert(outer);
                }
            }
        }
        if calls.is_empty() || !stack.is_empty() || calls.len() > 128 {
            return None;
        }
        calls.sort_unstable();
        let mut issues = Vec::new();
        for at in calls {
            let msg = format!("unknown function '{}'", d.text[at]);
            if mask.is_some() && at < end {
                for &ty in &types {
                    let name = format!("{ty:?}").to_ascii_uppercase();
                    issues.push(self.issue(
                        at,
                        0,
                        format!("{msg} (in '{}' with {family} = {name})", d.text[1]),
                    ));
                }
            } else {
                issues.push(self.issue(at, 0, msg));
            }
        }
        (!issues.is_empty()).then_some(issues)
    }
}
