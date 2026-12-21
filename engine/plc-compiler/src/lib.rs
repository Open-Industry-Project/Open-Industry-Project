//! Shared Structured Text compiler passes. Offsets are UTF-16 code units in both hosts.
mod access;
mod aggregate_source;
mod blocks;
pub mod chart_source;
mod check;
mod compatibility;
mod configuration;
mod constant_source;
mod constants;
mod control;
mod dependencies;
mod diagnostics;
pub mod diagram_source;
mod emit;
mod expressions;
mod fbd;
pub mod function_source;
pub mod generics;
mod incremental;
pub mod ladder;
mod layout;
pub mod lexer;
mod located_source;
pub mod lower_source;
pub mod network_source;
mod object_source;
mod parser;
mod plan;
mod project;
pub mod query;
mod recursion;
mod rules;
mod scope;
mod sfc;
mod source;
mod source_body;
mod source_build;
mod standard;
pub mod standard_records;
mod subscripts;
pub mod surface;
mod type_names;
#[cfg(all(target_arch = "wasm32", not(feature = "embedded")))]
mod wasm;

/// The PLCopen single-axis motion prelude source shared with the exporter.
pub const MOTION_ST: &str = include_str!("motion.st");

/// The spelling used for direct operands and device I/O.
pub fn canonical_address(raw: &str) -> Option<String> {
    located_source::Address::parse(&raw.trim().to_ascii_uppercase()).map(|a| a.key)
}

/// Project-test literals use the compiler's TIME units and separators.
pub fn time_literal_ms(raw: &str) -> Option<f64> {
    source::duration(&raw.to_ascii_uppercase())
}

pub use diagnostics::{Diagnostic, diagnose};
pub use emit::{PortBindings, emit};
pub use plan::plan;
pub use query::{
    ControllerSection, MachineLibrary, SourceStructure, controller_sections, encode_structure,
    located_vars, scan_structure, source_words, specialize_functions, value_refs,
};
pub use surface::{CompiledSurface, SurfaceData, SurfaceTask, SurfaceVar, supports_surface, surface_from_image};
pub use rules::Scalar;
pub use source_body::calendar::{compose_time, parse_time_text};
pub use source_build::{
    ArrayPort, ArrayPorts, BulkShape, ConfigPort, ConfigShape, Connection, FaultDetail, Field,
    Image, Instance, Record, Schedule, SharedArrayRoots, Task, array_element, array_index,
};

/// Public pins of a standard block. Offsets are relative to its instance.
pub struct StandardPin {
    pub name: &'static str,
    pub offset: u32,
    pub scalar: Scalar,
    pub input: bool,
    pub edge: bool,
}

pub fn standard_pins(kind: usize) -> Option<impl Iterator<Item = StandardPin>> {
    let pins = standard_records::pins(kind)?;
    let offsets = standard_records::offsets(kind)?;
    let edges = standard_records::edges(kind);
    Some(
        pins.iter()
            .zip(offsets)
            .filter_map(move |(&(name, scalar, direction), offset)| {
                (direction != 0).then_some(StandardPin {
                    name,
                    offset,
                    scalar,
                    input: direction == 1,
                    edge: edges.contains(&name),
                })
            }),
    )
}

/// Output offsets for the PLC motion import, in AXIS_KERNEL declaration order.
pub fn axis_kernel_offsets() -> [u32; 11] {
    standard_records::offsets(standard_records::AXIS)
        .expect("axis record layout")
        .try_into()
        .expect("axis record fields")
}

/// One session per compiler worker. Syntax identities never cross sessions.
#[derive(Default)]
pub struct Compiler {
    builds: source_build::Session,
    previous: incremental::Document,
    cache: parser::Cache,
    blocks: blocks::Index,
    checker: check::Checker,
    revision: u32,
    removed: Vec<u16>,
}

impl Compiler {
    /// Compile the force-aware bodies once, on the first force. Use a
    /// separate session so this cannot evict the editor's incremental state.
    pub fn compile_held(&self, source: &[u16], slots: [u32; 3]) -> Option<Image> {
        let mut session = source_build::Session::default();
        session.hold = Some(slots);
        session.compile(&mut check::Checker::default(), source)
    }

    pub fn held(&self, source: &[u16], slots: [u32; 3]) -> Vec<u8> {
        let Some(image) = self.compile_held(source, slots) else {
            return Vec::new();
        };
        let mut bytes = Vec::new();
        for record in image
            .blocks
            .iter()
            .chain(std::iter::once(&image.main))
            .chain(&image.others)
        {
            bytes.extend((record.module.len() as u32).to_le_bytes());
            bytes.extend_from_slice(&record.module);
        }
        bytes
    }

    /// Diagnostics are a separate query so successful builds do no recovery work.
    pub fn issues(&self, source: &[u16]) -> Vec<u32> {
        diagnostics::encode(source)
    }

    /// Top-level POUs and type declarations inside valid `TYPE ... END_TYPE` blocks.
    pub fn outline(&self, source: &[u16]) -> Vec<u32> {
        query::outline(source)
    }

    /// Every identifier token matching `name` (ASCII case-insensitive), as `[offset, line]` pairs.
    pub fn text_refs(&self, source: &[u16], name: &[u16]) -> Vec<u32> {
        query::text_refs(source, name)
    }

    /// Top-level PROGRAM/CONFIGURATION structure and task INTERVAL offsets.
    pub fn sections(&self, source: &[u16]) -> Vec<u32> {
        query::encode_structure(source)
    }

    /// Declared `ident AT %addr` located variables as length-prefixed UTF-8 pairs.
    pub fn located(&self, source: &[u16]) -> Vec<u8> {
        query::located_vars(source)
    }

    /// Unique ASCII-folded identifiers and keywords for dialog/name validation.
    pub fn source_words(&self, source: &[u16]) -> Vec<u8> {
        query::source_words(source)
    }

    /// Variable and `inst.member` value references for live value overlays.
    pub fn value_refs(&self, source: &[u16]) -> Vec<u32> {
        query::value_refs(source)
    }

    /// Dispatch a JSON editor query over `source` and UTF-8 JSON `input`.
    pub fn query_json(&self, op: u32, source: &[u16], input: &[u8]) -> Vec<u8> {
        query::query_json(op, source, input)
    }

    /// Compile `source` and return `{ surface, tasks, kinds }` JSON bytes directly from
    /// the compiled image without instantiating a JS Arena/LocalPlcLink. Returns empty
    /// when the program does not compile or requires the JS fallback.
    pub fn surface_json(&mut self, source: &[u16], tags: &[u16]) -> Vec<u8> {
        let Some(image) = self.compile(source) else {
            return Vec::new();
        };
        if !surface::supports_surface(&image) {
            return Vec::new();
        }
        let tag_text = String::from_utf16_lossy(tags);
        let asked: Vec<&str> = if tag_text.is_empty() {
            Vec::new()
        } else {
            tag_text.split('\n').filter(|s| !s.is_empty()).collect()
        };
        surface::surface_from_image(&image, &asked)
            .to_json()
            .into_bytes()
    }

    /// Compile a complete ST unit for the shared scan ABI without a JS host.
    /// A unit needing the general compiler returns None before it can run.
    pub fn compile(&mut self, source: &[u16]) -> Option<Image> {
        self.builds.compile(&mut self.checker, source)
    }

    /// The worker transport serializes only finished programs.
    pub fn build(&mut self, source: &[u16]) -> Vec<u8> {
        self.builds
            .build(&mut self.checker, source)
            .unwrap_or_default()
    }

    /// The header gives token words, reused prefix and suffix token counts,
    /// then a revision for the host's token cache. Zero means transient.
    /// After the grammar come [first token, last token, block id] triples
    /// and a final word giving their count, even on a lexical error.
    pub fn read(&mut self, source: &[u16]) -> Vec<u32> {
        self.compile_source(source, None)
    }

    /// Apply a UTF-16 replacement against the last complete document. An
    /// empty result asks the caller to send a fresh snapshot. A lexical
    /// error is a normal diagnostic packet and preserves the previous base.
    pub fn edit(&mut self, base: u32, from: u32, to: u32, insert: &[u16]) -> Vec<u32> {
        let (from, to) = (from as usize, to as usize);
        let old = &self.previous.text;
        if base == 0 || base != self.revision || from > to || to > old.len() {
            return vec![];
        }
        let suffix = old.len() - to;
        let size = (from + suffix).saturating_add(insert.len());
        if !(incremental::MIN_DOCUMENT..=incremental::MAX_DOCUMENT).contains(&size) {
            return vec![];
        }
        // Save only the replaced range. Equal-width edits leave the suffix
        // in place. Preserve the last good document through lexical errors.
        let common = incremental::Common {
            prefix: from,
            suffix,
            old_len: old.len(),
        };
        let mut source = std::mem::take(&mut self.previous.text);
        self.removed.clear();
        self.removed
            .extend(source.splice(from..to, insert.iter().copied()));
        let packet = self.compile_source(&source, Some(common));
        if packet[3] == 0 {
            source.splice(from..from + insert.len(), self.removed.drain(..));
        }
        self.previous.text = source;
        packet
    }

    fn compile_source(
        &mut self,
        source: &[u16],
        unchanged: Option<incremental::Common>,
    ) -> Vec<u32> {
        let (tokens, reused) = self.previous.read_at(source, unchanged);
        let mut tree = Vec::new();
        let (prefix, suffix) = reused.unwrap_or_default();
        if tokens
            .as_chunks::<{ lexer::STRIDE }>()
            .0
            .last()
            .is_some_and(|t| t[0] != lexer::ERROR)
        {
            parser::parse(
                source,
                tokens,
                &mut tree,
                reused.map(|(a, b)| (&mut self.cache, a, b)),
            );
            self.blocks.append(source, tokens, &mut tree);
        } else {
            tree.push(0);
        }
        let revision = if reused.is_some() {
            self.revision = self.revision.wrapping_add(1).max(1);
            self.revision
        } else {
            0
        };
        let mut result = Vec::with_capacity(4 + tokens.len() + tree.len());
        result.extend([tokens.len() as u32, prefix as u32, suffix as u32, revision]);
        result.extend_from_slice(tokens);
        result.extend_from_slice(&tree);
        result
    }
}

#[cfg(test)]
mod tests {
    use super::Compiler;

    #[test]
    fn edit_rolls_back_only_the_splice_and_reuses_the_document() {
        let mut compiler = Compiler::default();
        let mut text: Vec<u16> = "x := x + 1;\r\n".repeat(650).encode_utf16().collect();
        let mut base = compiler.read(&text)[3];
        let address = compiler.previous.text.as_ptr();
        for (i, (offset, len, value)) in [
            (9, 1, "9"),
            (0, 1, "(*"),
            (0, 0, "(* 🚀 *)\n"),
            (4200, 5, "'unfinished"),
            (400, 16, "x"),
            (0, 9, ""),
            (3600, 0, "(* ; *)"),
            (5000, 3, "\r\n"),
        ]
        .into_iter()
        .enumerate()
        {
            let insert: Vec<_> = value.encode_utf16().collect();
            let mut next = text.clone();
            next.splice(offset..offset + len, insert.iter().copied());
            let clean = Compiler::default().read(&next);
            let edit = compiler.edit(base, offset as u32, (offset + len) as u32, &insert);
            assert_eq!(&edit[4..], &clean[4..]);
            assert_eq!(edit[3] == 0, clean[3] == 0);
            if edit[3] != 0 {
                base = edit[3];
                text = next;
            }
            assert_eq!(compiler.previous.text, text);
            if i == 0 {
                assert_eq!(compiler.previous.text.as_ptr(), address);
                assert_eq!(compiler.removed.len(), 1);
            }
        }
    }
}
