//! Member visibility and reference lifetimes. The checker reads one table
//! per session, using the declaring frame even when a method hides a field.
const OWNER: u32 = 1;
const DESCENDANT: u32 = 2;
const OUTSIDE: u32 = 4;
const EVERYONE: u32 = OWNER | DESCENDANT | OUTSIDE;

// A result slot dies on return, but a reference stored in it can escape.
const TEMPORARY: u32 = 1;
const LOCAL_REFERENCE: u32 = 2;

pub(crate) fn plan(input: &[u32]) -> Vec<u32> {
    if !input.is_empty() {
        return Vec::new();
    }
    // PUBLIC, PRIVATE, PROTECTED, INTERNAL.
    let mut table = vec![EVERYONE, OWNER, OWNER | DESCENDANT, EVERYONE];
    // Columns are VAR, VAR_TEMP, VAR_IN_OUT and other sections.
    // Only a configured program keeps its in-out binding across calls.
    table.extend([0, TEMPORARY, 0, 0]); // Program
    table.extend([0, TEMPORARY, TEMPORARY, 0]); // Block instance
    let local = TEMPORARY | LOCAL_REFERENCE;
    table.extend([local, local, TEMPORARY, TEMPORARY]); // Method or function
    table.extend([TEMPORARY; 4]); // Result
    table
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inheritance_and_borrowing() {
        let rules = plan(&[]);
        let (visibility, lifetimes) = rules.split_at(4);
        assert_eq!(visibility[1] & DESCENDANT, 0);
        assert_ne!(visibility[2] & DESCENDANT, 0);
        assert_eq!(visibility[2] & OUTSIDE, 0);
        let [program, block, call, result] = lifetimes.as_chunks::<4>().0 else {
            panic!("incomplete frame table")
        };
        assert_eq!(program[2], 0);
        assert_eq!(block[2], TEMPORARY);
        assert_eq!(block[1], TEMPORARY);
        assert_ne!(call[1] & LOCAL_REFERENCE, 0);
        assert_eq!(result[1] & LOCAL_REFERENCE, 0);
        assert!(plan(&[0]).is_empty());
    }
}
