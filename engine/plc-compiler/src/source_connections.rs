//! Resolve instance endpoints after every program region has an address.
//! A release copies the connected inputs, calls the body, then copies outputs.
use super::*;

#[path = "source_connections/issues.rs"]
mod issues;
pub(crate) use issues::diagnose;
#[path = "source_connections/paths.rs"]
pub(super) mod paths;

struct Ports<'a> {
    source: &'a [u16],
    tokens: &'a [u32],
    globals: &'a Record,
    records: &'a [Record],
    instances: HashMap<String, (&'a str, u32, usize)>,
}

pub(super) fn field(record: &Record, name: &str) -> Option<usize> {
    record
        .fields
        .iter()
        .position(|f| f.name.eq_ignore_ascii_case(name))
}

impl Ports<'_> {
    fn endpoint(
        &self,
        path: &source::Endpoint,
        write: bool,
        ty: Scalar,
        capacity: u16,
        reason: &str,
    ) -> Option<Endpoint> {
        let (source, tokens) = (self.source, self.tokens);
        let &source::Endpoint::Path(at, member) = path else {
            return None;
        };
        let key = word(source, tokens, at)?;
        let (f, base, path_str) = if let Some(pin) = member {
            let &(owner, base, index) = self.instances.get(&key)?;
            let record = self.records.get(index)?;
            let Some(fi) = field(record, &word(source, tokens, pin)?) else {
                crate::diagnostics::record_tok(tokens, pin, true, || {
                    format!("'{owner}' has no field")
                });
                return None;
            };
            let f = &record.fields[fi];
            if f.section != if write { 1 } else { 2 } {
                crate::diagnostics::record_tok(tokens, pin, true, || {
                    if write {
                        format!("'{owner}.{}' is not a VAR_INPUT", f.name)
                    } else {
                        format!("'{owner}.{}' is not a VAR_OUTPUT", f.name)
                    }
                });
                return None;
            }
            (f, base, format!("{owner}.{}", f.name))
        } else {
            let Some(fi) = field(self.globals, &key) else {
                let raw = Span::at(tokens, at)
                    .and_then(|s| s.text(source))
                    .unwrap_or(key);
                crate::diagnostics::record_tok(tokens, at, true, || {
                    format!("unknown configuration variable '{raw}'")
                });
                return None;
            };
            let f = &self.globals.fields[fi];
            if write
                && (f.section == source::TAG + 1 || f.constant || key.starts_with("OIP_CONST_"))
            {
                crate::diagnostics::record_tok(tokens, at, true, || {
                    format!("'{}' is read-only", f.name)
                });
                return None;
            }
            (f, GUARD, f.name.clone())
        };
        let got = f.scalar?;
        if got != ty || f.capacity != capacity {
            let got_name = format!("{got:?}").to_ascii_uppercase();
            let want_name = format!("{ty:?}").to_ascii_uppercase();
            crate::diagnostics::record_tok(tokens, at, true, || match reason {
                "trigger" => format!("task trigger must be BOOL, got {got_name}"),
                "alias" => format!("VAR_IN_OUT needs exactly {want_name}, got {got_name}"),
                _ => {
                    if write {
                        format!("cannot assign {want_name} to '{path_str}' of type {got_name} ({want_name} does not fit)")
                    } else {
                        format!("cannot assign {got_name} to target of type {want_name} (needs exactly {want_name})")
                    }
                }
            });
            return None;
        }
        Some(Endpoint {
            path: path_str,
            offset: base.checked_add(f.offset)?,
        })
    }
}

fn subrange_keys(expansion: &crate::lower_source::Expansion) -> impl Iterator<Item = &str> {
    expansion.names.iter().filter_map(|s| s.strip_prefix('#'))
}

fn declared_ranges<'a>(
    declarations: impl Iterator<Item = &'a str>,
) -> Option<HashMap<String, (i128, i128, &'a str)>> {
    let mut ranges = HashMap::new();
    for value in declarations {
        let mut parts = value.split(':');
        let path = parts.next()?.to_ascii_uppercase();
        let name = parts.next()?;
        ranges.insert(
            path,
            (
                parts.next()?.parse::<i128>().ok()?,
                parts.next()?.parse::<i128>().ok()?,
                name,
            ),
        );
    }
    Some(ranges)
}

impl Image {
    /// Compare these keys in declaration order before transferring a live image.
    pub fn subrange_keys(&self) -> impl Iterator<Item = &str> {
        self.expansion.iter().flat_map(subrange_keys)
    }

    /// Scalar bounds and type name by uppercase declaration path, before
    /// any instance and device aliases. Bind these once for operator writes.
    pub fn declared_ranges(&self) -> Option<HashMap<String, (i128, i128, &str)>> {
        declared_ranges(self.subrange_keys())
    }
}

impl Schedule {
    // Range checks happen on the destination. Reject an invalid literal
    // immediately and guard every subsequent port copy before it writes.
    pub(super) fn bind_ranges(
        &mut self,
        expansion: &crate::lower_source::Expansion,
        globals: &Record,
        main: &Record,
        others: &[Record],
    ) -> Option<()> {
        let ranges = declared_ranges(subrange_keys(expansion))?;
        if ranges.is_empty() {
            return Some(());
        }
        let types = self
            .instances
            .iter()
            .map(|p| {
                Some((
                    p.name.to_ascii_uppercase(),
                    std::iter::once(main).chain(others).nth(p.program)?,
                ))
            })
            .collect::<Option<HashMap<_, _>>>()?;
        for p in &mut self.instances {
            let record = *types.get(&p.name.to_ascii_uppercase())?;
            for wire in &mut p.connections {
                let (owner, pin) = if wire.output {
                    let target = &wire.endpoint.as_ref()?.path;
                    if let Some((name, field)) = target.split_once('.') {
                        (*types.get(&name.to_ascii_uppercase())?, field)
                    } else {
                        (globals, target.as_str())
                    }
                } else {
                    (record, wire.name.as_str())
                };
                let path = if owner.name.is_empty() {
                    pin.to_owned()
                } else {
                    format!("{}.{pin}", owner.name)
                };
                let Some(&(lo, hi, name)) = ranges.get(&path.to_ascii_uppercase()) else {
                    continue;
                };
                let ty = owner.fields[field(owner, pin)?].scalar?;
                if let Some(n) = wire.literal
                    && !(lo..=hi).contains(&(n as i128))
                {
                    crate::diagnostics::record_span(
                        wire.span.from,
                        wire.span.to,
                        wire.span.line,
                        wire.span.column,
                        true,
                        || format!("{} is outside {name}", n as i128),
                    );
                    return None;
                }
                wire.range = Some((ty, lo, hi, name.to_owned()));
            }
        }
        Some(())
    }
    pub(super) fn connect(
        &mut self,
        source: &[u16],
        tokens: &[u32],
        config: &source::Config,
        globals: &Record,
        records: &[Record],
    ) -> Option<()> {
        if config.tasks.iter().all(|t| t.trigger.is_none())
            && config.instances.iter().all(|p| p.connections.is_empty())
        {
            return Some(());
        }
        let ports = Ports {
            source,
            tokens,
            globals,
            records,
            instances: self
                .instances
                .iter()
                .map(|p| {
                    (
                        p.name.to_ascii_uppercase(),
                        (p.name.as_str(), p.base, p.program),
                    )
                })
                .collect(),
        };
        for (task, def) in self.tasks.iter_mut().zip(&config.tasks) {
            if let Some(path) = &def.trigger {
                task.trigger = Some(ports.endpoint(path, false, Scalar::Bool, 0, "trigger")?);
            }
        }
        let mut targets = HashSet::new();
        let mut bindings = Vec::new();
        for (instance, def) in self.instances.iter().zip(&config.instances) {
            let record = records.get(instance.program)?;
            let mut wires = Vec::new();
            for arg in &def.connections {
                let span = Span::at(tokens, arg.pin)?;
                if let Some((ty, capacity)) = arg.alias {
                    let source::Endpoint::Path(at, None) = arg.value else {
                        crate::diagnostics::record_tok(tokens, arg.pin, true, || {
                            "VAR_IN_OUT binding requires a writable VAR_GLOBAL".into()
                        });
                        return None;
                    };
                    let key = word(source, tokens, at)?;
                    if key.starts_with("OIP_IO_")
                        || field(globals, &key)
                            .is_none_or(|fi| globals.fields[fi].section != source::GLOBAL)
                    {
                        crate::diagnostics::record_tok(tokens, at, true, || {
                            "VAR_IN_OUT binding requires a writable VAR_GLOBAL".into()
                        });
                        return None;
                    }
                    let endpoint =
                        ports.endpoint(&arg.value, true, ty, capacity, "alias")?;
                    wires.push(Connection {
                        range: None,
                        span,
                        name: span.text(source)?,
                        alias: true,
                        output: false,
                        pin: endpoint.offset,
                        endpoint: Some(endpoint),
                        size: 0,
                        literal: None,
                        boolean: false,
                        bytes: [0; 8],
                    });
                    continue;
                }
                let f = &record.fields[field(record, &span.text(source)?)?];
                let ty = f.scalar?;
                let pin = instance.base.checked_add(f.offset)?;
                let size = layout::plan(&[1, ty as u32, u32::from(f.capacity)])
                    .first()
                    .copied()? as usize;
                let mut bytes = [0u8; 8];
                let mut literal = None;
                let endpoint = match &arg.value {
                    source::Endpoint::Path(..) => Some(ports.endpoint(
                        &arg.value,
                        arg.output,
                        ty,
                        f.capacity,
                        "wire",
                    )?),
                    source::Endpoint::Literal(n) => {
                        if arg.output {
                            return None;
                        }
                        literal = Some(*n);
                        bytes = match ty {
                            Scalar::Real => u64::from((*n as f32).to_bits()).to_le_bytes(),
                            Scalar::Lreal | Scalar::Time => n.to_le_bytes(),
                            Scalar::Bool
                            | Scalar::Sint
                            | Scalar::Int
                            | Scalar::Dint
                            | Scalar::Lint
                            | Scalar::Usint
                            | Scalar::Uint
                            | Scalar::Udint
                            | Scalar::Ulint
                            | Scalar::Byte
                            | Scalar::Word
                            | Scalar::Dword
                            | Scalar::Lword => (*n as i64).to_le_bytes(),
                            _ => return None,
                        };
                        None
                    }
                };
                if !targets.insert(if arg.output {
                    endpoint.as_ref()?.offset
                } else {
                    pin
                }) {
                    crate::diagnostics::record_span(
                        span.from,
                        span.to,
                        span.line,
                        span.column,
                        true,
                        || {
                            if arg.output {
                                "destination is written by more than one source".into()
                            } else {
                                format!("'{}' is connected twice (more than one source)", f.name)
                            }
                        },
                    );
                    return None;
                }
                wires.push(Connection {
                    range: None,
                    alias: false,
                    name: f.name.clone(),
                    span,
                    output: arg.output,
                    endpoint,
                    pin,
                    size,
                    literal,
                    bytes,
                    boolean: ty == Scalar::Bool,
                });
            }
            bindings.push(wires);
        }
        for (p, connections) in self.instances.iter_mut().zip(bindings) {
            p.connections = connections;
        }
        Some(())
    }
}

impl Instance {
    /// Apply one side of the port transfers to this instance's memory.
    pub fn transfer(&self, arena: &mut [u8], outputs: bool) -> Option<()> {
        for wire in self
            .connections
            .iter()
            .filter(|w| !w.alias && w.output == outputs)
        {
            let pin = wire.pin as usize;
            let n = wire.size;
            if let Some(endpoint) = &wire.endpoint {
                let at = endpoint.offset as usize;
                let (src, dst) = if outputs { (pin, at) } else { (at, pin) };
                if src.checked_add(n)? > arena.len() || dst.checked_add(n)? > arena.len() {
                    return None;
                }
                if let Some((ty, lo, hi, _)) = wire.range {
                    let raw = &arena[src..src + n];
                    let value = match ty {
                        Scalar::Int => i128::from(i16::from_le_bytes(raw.try_into().ok()?)),
                        Scalar::Lint => i128::from(i64::from_le_bytes(raw.try_into().ok()?)),
                        Scalar::Ulint => i128::from(u64::from_le_bytes(raw.try_into().ok()?)),
                        _ => return None,
                    };
                    if !(lo..=hi).contains(&value) {
                        return None;
                    }
                }
                arena.copy_within(src..src + n, dst);
            } else {
                arena
                    .get_mut(pin..pin.checked_add(n)?)?
                    .copy_from_slice(wire.bytes.get(..n)?);
            }
        }
        Some(())
    }
}

#[cfg(test)]
mod tests {
    use crate::Compiler;
    #[test]
    fn forward_port_wires_and_trigger_are_bound_by_address() {
        let text="PROGRAM P VAR_INPUT i:INT; END_VAR VAR_OUTPUT q:INT; ready:BOOL; END_VAR q:=i; END_PROGRAM
          CONFIGURATION Cell VAR_GLOBAL n:INT; END_VAR
          RESOURCE West ON PLC TASK T(SINGLE:=B.ready, PRIORITY:=1); PROGRAM A WITH T : P(i:=B.q,q=>n); END_RESOURCE
          RESOURCE East ON PLC TASK T(INTERVAL:=T#10ms,PRIORITY:=0); PROGRAM B WITH T : P(i:=-3); END_RESOURCE END_CONFIGURATION";
        let mut c = Compiler::default();
        let mut build = |s: &str| c.compile(&s.encode_utf16().collect::<Vec<_>>());
        let mut image = build(text).unwrap();
        let s = image.schedule.unwrap();
        assert_eq!(s.tasks[0].trigger.as_ref().unwrap().path, "B.ready");
        let [a, b] = s.instances.as_slice() else {
            panic!()
        };
        b.transfer(&mut image.initial, false).unwrap();
        assert_eq!(
            &image.initial[b.base as usize..][..2],
            &(-3i16).to_le_bytes()
        );
        image.initial[b.base as usize + 2] = 9;
        a.transfer(&mut image.initial, false).unwrap();
        assert_eq!(image.initial[a.base as usize], 9);
        for (from, to) in [
            ("B.q", "B.i"),
            ("B.ready", "B.q"),
            ("q=>n", "i=>n"),
            ("i:=-3", "i:=-40000"),
            ("i:=-3", "i:=3,q=>n"),
        ] {
            assert!(build(&text.replace(from, to)).is_none(), "{to}");
        }
    }
}
