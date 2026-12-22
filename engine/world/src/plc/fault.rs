//! Decode a runtime PLC trap's source position from the compiled image and
//! clear the 8-byte fault guard to match the browser host's arena state.
use oip_plc_compiler::Compiler;

fn line_col(source: &[u16], offset: usize) -> (usize, usize) {
    let end = offset.min(source.len());
    let mut line = 1;
    let mut start = 0;
    for (i, &unit) in source[..end].iter().enumerate() {
        if unit == 10 {
            line += 1;
            start = i + 1;
        }
    }
    (line, end - start + 1)
}

#[derive(Debug, serde::Serialize)]
pub(crate) struct Fault {
    message: String,
    #[serde(flatten)]
    position: Option<Position>,
}

#[derive(Debug, serde::Serialize)]
struct Position {
    offset: u32,
    line: usize,
    col: usize,
}

impl Fault {
    /// A fault with no position in a program's text.
    pub(super) fn plain(message: String) -> Self {
        Self {
            message,
            position: None,
        }
    }
}

impl std::fmt::Display for Fault {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)?;
        if let Some(site) = &self.position {
            write!(f, " (line {}, column {})", site.line, site.col)?;
        }
        Ok(())
    }
}

pub(super) fn take_fault(arena: &mut [u8], source: &[u16], error: &str) -> Option<Fault> {
    let fault = oip_plc_host::ScanFault::read(arena)?;
    arena[..8].fill(0);
    let base = error.split_once(" (body ").map_or(error, |(msg, _)| msg);
    // Only a fault needs the source map. Avoid retaining the expanded document
    // or serializing a second copy of the program image during the run.
    let Some((offset, bounds)) = Compiler::default()
        .compile(source)
        .and_then(|image| image.fault_site(fault.body, fault.offset))
    else {
        return Some(Fault {
            message: base.to_owned(),
            position: None,
        });
    };
    let (line, col) = line_col(source, offset as usize);
    let detail = match bounds {
        Some((lo, hi)) => format!(" [{lo}..{hi}]"),
        None => String::new(),
    };
    Some(Fault {
        message: format!("{base}{detail}"),
        position: Some(Position { offset, line, col }),
    })
}
