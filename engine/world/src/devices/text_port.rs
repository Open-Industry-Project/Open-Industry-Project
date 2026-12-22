//! A script's text ports. The logic holds numbers only, so these components
//! compare a string tag or put one together.
use super::*;

/// The limit of a text tag, in UTF-16 units.
const LIMIT: usize = 1024;

#[derive(Clone)]
pub(super) struct TextPort {
    source: String,
    text: String,
    action: Action,
    /// The string tag as the controller last left it.
    received: String,
    label: String,
}

#[derive(Clone)]
enum Action {
    Match {
        compare: fn(&str, &str) -> bool,
        listed: bool,
        found: Field,
        index: Field,
        length: Field,
    },
    Source(Box<Source>),
}

#[derive(Clone)]
struct Source {
    tag: Field,
    switched: bool,
    enable: Target,
    listed: bool,
    index: Target,
    mark: String,
    numbered: bool,
    number: Target,
    digits: usize,
}

/// Empty text would start every tag, so it matches only an empty one.
fn compare(kind: &str) -> fn(&str, &str) -> bool {
    match kind {
        "prefix" => |tag, text| tag == text || !text.is_empty() && tag.starts_with(text),
        "contains" => |tag, text| tag == text || !text.is_empty() && tag.contains(text),
        _ => |tag, text| tag == text,
    }
}

fn entries(list: &str) -> impl Iterator<Item = &str> {
    list.split(',').map(str::trim)
}

fn clip(text: &mut String) {
    let mut units = 0;
    let end = text.char_indices().find_map(|(at, ch)| {
        units += ch.len_utf16();
        (units > LIMIT).then_some(at)
    });
    if let Some(end) = end {
        text.truncate(end);
    }
}

impl TextPort {
    pub fn new(spec: &Value) -> Self {
        let field = |name| Field::from(key(spec, name));
        let action = if spec["kind"] == "textMatch" {
            Action::Match {
                compare: compare(key(spec, "compare")),
                listed: !key(spec, "indexTag").is_empty(),
                found: field("matchTag"),
                index: field("indexTag"),
                length: field("lengthTag"),
            }
        } else {
            Action::Source(Box::new(Source {
                tag: field("target"),
                switched: spec["switched"] == true,
                enable: Target::field(spec, "enable"),
                listed: spec["listed"] == true,
                index: Target::field(spec, "index"),
                mark: key(spec, "mark").into(),
                numbered: spec["numbered"] == true,
                number: Target::field(spec, "number"),
                digits: number(&spec["digits"]) as usize,
            }))
        };
        Self {
            source: key(spec, "source").into(),
            text: key(spec, "text").into(),
            action,
            received: String::new(),
            label: String::new(),
        }
    }

    /// The tags whose value on the preceding step the port reads.
    pub fn locals(&mut self) -> impl Iterator<Item = &mut LocalPort> {
        let targets = match &mut self.action {
            Action::Source(source) => {
                let Source {
                    enable,
                    index,
                    number,
                    ..
                } = &mut **source;
                Some([enable, index, number])
            }
            Action::Match { .. } => None,
        };
        targets
            .into_iter()
            .flatten()
            .filter_map(|target| match target {
                Target::Signal(local) => Some(local),
                _ => None,
            })
    }

    /// A controller outside the app has the last word on a tag it writes.
    pub fn receive(&mut self, links: &Tags, commands: &Tags) {
        let next = links
            .get(&self.source)
            .or_else(|| commands.get(&self.source))
            .and_then(Value::as_str)
            .unwrap_or_default();
        if self.received != next {
            self.received.clear();
            self.received.push_str(next);
        }
    }

    pub fn publish(
        &mut self,
        frame: &mut Frame,
        switch: Input,
        beam: &crate::sensors::Measurement<'_>,
        bus: &Bus,
        io: &LogicIo,
        outputs: &[f64],
    ) {
        match &mut self.action {
            Action::Match {
                compare,
                listed,
                found,
                index,
                length,
            } => {
                let at = if *listed {
                    entries(&self.text).position(|entry| compare(&self.received, entry))
                } else {
                    compare(&self.received, &self.text).then_some(0)
                };
                found.set(&mut frame.tags, at.is_some());
                index.set(&mut frame.tags, at.map_or(-1., |i| i as f64));
                length.set(&mut frame.tags, self.received.encode_utf16().count() as f64);
            }
            Action::Source(s) => {
                self.label.clear();
                let on = match &s.enable {
                    // A tag another part writes is not driven, and still counts.
                    Target::Command => !s.switched || switch.value(bus) != 0.,
                    local => local.read(switch, bus, io, outputs) != 0.,
                };
                if on {
                    let level = |target: &Target| target.read(Input::default(), bus, io, outputs);
                    if s.listed {
                        let i = level(&s.index);
                        if i >= 0. {
                            self.label
                                .push_str(entries(&self.text).nth(i as usize).unwrap_or_default());
                        }
                    } else {
                        self.label.push_str(&self.text);
                    }
                    self.label.push_str(&self.received);
                    match beam.marks.and_then(|marks| marks.get(s.mark.as_str())) {
                        Some(Value::String(text)) => self.label.push_str(text),
                        Some(Value::Number(n)) => self.label.push_str(
                            ryu_js::Buffer::new().format_finite(n.as_f64().unwrap_or_default()),
                        ),
                        _ => (),
                    }
                    if s.numbered {
                        use std::fmt::Write;
                        let n = level(&s.number);
                        let n = if n.is_finite() { n as i64 } else { 0 };
                        write!(self.label, "{n:0width$}", width = s.digits).unwrap();
                    }
                    clip(&mut self.label);
                }
                s.tag.text(&mut frame.tags, &self.label);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_text_matches_only_an_empty_tag() {
        for kind in ["exact", "prefix", "contains"] {
            assert!(compare(kind)("", ""));
            assert!(!compare(kind)("LOT-7", ""));
            assert!(compare(kind)("LOT-7", "LOT-7"));
        }
        assert!(compare("prefix")("LOT-7", "LOT"));
        assert!(!compare("prefix")("LOT-7", "OT-"));
        assert!(compare("contains")("LOT-7", "OT-"));
        assert!(!compare("exact")("LOT-7", "LOT"));
    }

    #[test]
    fn clipping_never_splits_a_character() {
        let mut text = "a".repeat(LIMIT - 1) + "\u{1F4E6}";
        clip(&mut text);
        assert_eq!(text.len(), LIMIT - 1);
        let mut text = "a".repeat(LIMIT);
        clip(&mut text);
        assert_eq!(text.len(), LIMIT);
    }
}
