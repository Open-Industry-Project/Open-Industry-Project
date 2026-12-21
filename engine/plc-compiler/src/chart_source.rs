//! Compile one SFC as state local to its POU. The transition planner decides
//! priority and simultaneous exits. Authored guards and actions are ST.
use crate::{
    diagram_source::{Token, tokens},
    incremental::MAX_DOCUMENT,
    lexer::{self, IDENT, NUM},
    parser::{self, FLAGS, STMT},
    sfc::{self, Op},
    source::duration,
};
use std::collections::{HashMap, HashSet};
use std::fmt::Write;

type Symbols = HashMap<String, String>;

struct Step {
    initial: bool,
    active: String,
    elapsed: String,
    enter: String,
    leave: String,
    clock: String,
}

struct Transition<'a> {
    sources: Vec<String>,
    destinations: Vec<String>,
    guard: &'a [Token],
    evaluated: String,
    result: String,
}

struct Action<'a> {
    name: String,
    body: &'a [Token],
    running: String,
}

struct Request {
    step: usize,
    qualifier: String,
    delay: String,
    sample: bool,
    requested: String,
}

#[derive(Default)]
struct Chart<'a> {
    steps: Vec<Step>,
    by_step: HashMap<String, usize>,
    transitions: Vec<Transition<'a>>,
    actions: Vec<Action<'a>>,
    requests: HashMap<String, Vec<Request>>,
}

struct Temps<'a> {
    instances: &'a Symbols,
    reserved: HashSet<String>,
    counts: HashMap<&'static str, usize>,
    declarations: String,
}

impl Temps<'_> {
    fn new_var(&mut self, stem: &'static str, ty: &str) -> String {
        let n = self.counts.entry(stem).or_default();
        loop {
            *n += 1;
            let name = format!("SFC_{stem}{n}");
            if !self.instances.contains_key(&name) && !self.reserved.contains(&name) {
                writeln!(self.declarations, "{name} : {ty};").unwrap();
                return name;
            }
        }
    }
    fn bit(&mut self, stem: &'static str) -> String {
        self.new_var(stem, "BOOL")
    }
}

struct Reader<'a>(&'a [Token]);

impl<'a> Reader<'a> {
    fn take(&mut self, value: &str) -> bool {
        if self.0.first().is_some_and(|t| t.value == value) {
            self.0 = &self.0[1..];
            return true;
        }
        false
    }

    fn expect(&mut self, value: &str) -> Option<()> {
        self.take(value).then_some(())
    }

    fn next(&mut self, kind: u32) -> Option<String> {
        let (t, tail) = self.0.split_first()?;
        if t.kind != kind {
            return None;
        }
        self.0 = tail;
        Some(t.value.clone())
    }

    fn until(&mut self, close: &str) -> Option<&'a [Token]> {
        let n = self.0.iter().position(|t| t.value == close)?;
        let tokens = &self.0[..n];
        self.0 = &self.0[n + 1..];
        Some(tokens)
    }

    fn endpoints(&mut self) -> Option<Vec<String>> {
        if !self.take("(") {
            return Some(vec![self.next(IDENT)?]);
        }
        let mut group = Vec::new();
        let mut seen = HashSet::new();
        loop {
            let name = self.next(IDENT)?;
            if !seen.insert(name.clone()) {
                return None;
            }
            group.push(name);
            if !self.take(",") {
                break;
            }
        }
        self.expect(")")?;
        (group.len() > 1).then_some(group)
    }

    fn step(&mut self, initial: bool, chart: &mut Chart<'a>, temps: &mut Temps) -> Option<()> {
        let name = self.next(IDENT)?;
        let step = chart.steps.len();
        if chart.by_step.insert(name, step).is_some() {
            return None;
        }
        self.expect(":")?;
        let mut seen = HashSet::new();
        while !self.take("END_STEP") {
            let action = self.next(IDENT)?;
            if !seen.insert(action.clone()) {
                return None;
            }
            self.expect("(")?;
            let qualifier = if self.0.first()?.value == ")" {
                "N".into()
            } else {
                self.next(IDENT)?
            };
            let mut sample = false;
            let mut delay = String::new();
            match qualifier.as_str() {
                "N" | "S" | "R" | "P" | "P0" | "P1" => {}
                "L" | "D" | "DS" | "SD" | "SL" => {
                    self.expect(",")?;
                    if self.0.first()?.kind == NUM {
                        delay = self.next(NUM)?;
                        if duration(&delay)? < 0.0 {
                            return None;
                        }
                    } else {
                        sample = true;
                        delay = self.next(IDENT)?;
                        loop {
                            if self.take("[") {
                                delay.push('[');
                                let token = self.0.first()?.kind;
                                if !matches!(token, IDENT | NUM) {
                                    return None;
                                }
                                delay.push_str(&self.next(token)?);
                                self.expect("]")?;
                                delay.push(']');
                            } else if self.take(".") {
                                delay.push('.');
                                delay.push_str(&self.next(IDENT)?);
                            } else {
                                break;
                            }
                        }
                    }
                }
                _ => return None,
            }
            self.expect(")")?;
            self.expect(";")?;
            chart.requests.entry(action).or_default().push(Request {
                step,
                qualifier,
                delay,
                sample,
                requested: temps.bit("REQ"),
            });
        }
        chart.steps.push(Step {
            initial,
            active: temps.bit("X"),
            elapsed: temps.new_var("T", "TIME"),
            enter: String::new(),
            leave: String::new(),
            clock: String::new(),
        });
        Some(())
    }

    fn read(mut self, temps: &mut Temps) -> Option<Chart<'a>> {
        let mut chart = Chart::default();
        let mut actions = HashSet::new();
        while !self.0.is_empty() {
            match self.next(IDENT)?.as_str() {
                "INITIAL_STEP" => self.step(true, &mut chart, temps)?,
                "STEP" => self.step(false, &mut chart, temps)?,
                "TRANSITION" => {
                    self.expect("FROM")?;
                    let sources = self.endpoints()?;
                    self.expect("TO")?;
                    let destinations = self.endpoints()?;
                    self.expect(":=")?;
                    let guard = self.until(";")?;
                    if guard.is_empty() {
                        return None;
                    }
                    self.expect("END_TRANSITION")?;
                    chart.transitions.push(Transition {
                        sources,
                        destinations,
                        guard,
                        evaluated: temps.bit("E"),
                        result: temps.bit("R"),
                    });
                }
                "ACTION" => {
                    let name = self.next(IDENT)?;
                    if !actions.insert(name.clone()) {
                        return None;
                    }
                    self.expect(":")?;
                    let body = self.until("END_ACTION")?;
                    chart.actions.push(Action {
                        name,
                        body,
                        running: temps.bit("RUN"),
                    });
                }
                _ => return None,
            }
            self.take(";");
        }
        if chart.requests.keys().any(|name| !actions.contains(name)) {
            return None;
        }
        for step in &mut chart.steps {
            step.enter = temps.bit("ENTER");
            step.leave = temps.bit("LEAVE");
            step.clock = temps.new_var("CLOCK", "TON");
        }
        Some(chart)
    }
}

impl Chart<'_> {
    fn fragment(&self, tokens: &[Token]) -> Option<String> {
        let mut code = String::new();
        let mut i = 0;
        while i < tokens.len() {
            let token = &tokens[i];
            if token.kind == IDENT
                && (i == 0 || tokens[i - 1].value != ".")
                && tokens.get(i + 1).is_some_and(|t| t.value == ".")
                && let Some(&index) = self.by_step.get(&token.value)
                && let field @ ("X" | "T") = tokens.get(i + 2)?.value.as_str()
            {
                if tokens.get(i + 3).is_some_and(|t| t.value == ":=")
                    || i > 0 && tokens[i - 1].value == "=>"
                {
                    return None;
                }
                let step = &self.steps[index];
                if field == "X" {
                    write!(code, "({} = TRUE) ", step.active).unwrap();
                } else {
                    write!(code, "({} + T#0ms) ", step.elapsed).unwrap();
                }
                i += 3;
            } else {
                write!(code, "{} ", token.value).unwrap();
                i += 1;
            }
        }
        Some(code)
    }

    fn plan(&self) -> Option<Vec<(Op, u32)>> {
        let mut packet = vec![self.steps.len() as u32];
        packet.extend(self.steps.iter().map(|s| u32::from(s.initial)));
        packet.push(self.transitions.len() as u32);
        for t in &self.transitions {
            for endpoints in [&t.sources, &t.destinations] {
                packet.push(endpoints.len() as u32);
                for name in endpoints {
                    packet.push(*self.by_step.get(name)? as u32);
                }
            }
        }
        let mut plan = Vec::new();
        sfc::walk(&packet, |op, i| plan.push((op, i)))?;
        Some(plan)
    }

    fn transitions(&self, out: &mut String, temps: &mut Temps) -> Option<()> {
        use Op::*;
        let initialized = temps.bit("INIT");
        let mut available = Vec::new();
        for (op, n) in self.plan()? {
            let i = n as usize;
            match op {
                Initial | Inactive => {
                    let step = &self.steps[i];
                    let value = if step.initial {
                        format!("NOT {initialized}")
                    } else {
                        "FALSE".into()
                    };
                    writeln!(out, "{} := {value};\n{} := FALSE;", step.enter, step.leave).unwrap();
                }
                SampleClock => {
                    let Step {
                        active,
                        clock,
                        elapsed,
                        ..
                    } = &self.steps[i];
                    writeln!(out, "IF {active} THEN {clock}(IN := TRUE, PT := T#106751d); {elapsed} := {clock}.ET; END_IF;").unwrap();
                }
                Started => writeln!(out, "{initialized} := TRUE;").unwrap(),
                ClearResult => {
                    available.clear();
                    writeln!(out, "{} := FALSE;", self.transitions[i].result).unwrap();
                }
                RequireAvailable => {
                    let step = &self.steps[i];
                    available.push(format!("{} AND NOT {}", step.active, step.leave));
                }
                WhenEnabled => {
                    let evaluated = &self.transitions[i].evaluated;
                    writeln!(
                        out,
                        "{evaluated} := {};\nIF {evaluated} THEN",
                        available.join(" AND ")
                    )
                    .unwrap();
                }
                Guard => {
                    let guard = self.fragment(self.transitions[i].guard)?;
                    writeln!(out, "IF {guard} THEN").unwrap();
                }
                Success => writeln!(out, "{} := TRUE;", self.transitions[i].result).unwrap(),
                Reserve => writeln!(out, "{} := TRUE;", self.steps[i].leave).unwrap(),
                RequestEntry => writeln!(out, "{} := TRUE;", self.steps[i].enter).unwrap(),
                EndTransition => out.push_str("END_IF; END_IF;\n"),
                FilterEntry => {
                    let Step {
                        enter,
                        active,
                        leave,
                        ..
                    } = &self.steps[i];
                    writeln!(out, "{enter} := {enter} AND (NOT {active} OR {leave});").unwrap();
                }
                Leave => {
                    let Step {
                        leave,
                        active,
                        clock,
                        ..
                    } = &self.steps[i];
                    writeln!(out, "IF {leave} THEN {active} := FALSE; {clock}(IN := FALSE, PT := T#106751d); END_IF;").unwrap();
                }
                Enter => {
                    let Step {
                        enter,
                        active,
                        clock,
                        elapsed,
                        ..
                    } = &self.steps[i];
                    writeln!(out, "IF {enter} THEN {active} := TRUE; {clock}(IN := TRUE, PT := T#106751d); {elapsed} := T#0ms; END_IF;").unwrap();
                }
            }
            if out.len() > MAX_DOCUMENT {
                return None;
            }
        }
        Some(())
    }

    fn requests(&self, out: &mut String, temps: &mut Temps, action: &Action) -> Option<String> {
        let mut run = Vec::new();
        writeln!(out, "{} := FALSE;", action.running).unwrap();
        let links = self
            .requests
            .get(&action.name)
            .map_or(&[][..], Vec::as_slice);
        let reset = any(links
            .iter()
            .filter(|r| r.qualifier == "R")
            .map(|r| self.steps[r.step].active.as_str())
            .collect());
        for link in links {
            let Step {
                active,
                elapsed,
                enter,
                leave,
                ..
            } = &self.steps[link.step];
            let q = link.qualifier.as_str();
            let requested = &link.requested;
            let held = matches!(q, "SD" | "SL").then(|| temps.bit("HELD"));
            let delay = if link.sample {
                let preset = temps.new_var("PRESET", "TIME");
                let sample = match &held {
                    Some(held) => format!("{enter} AND NOT {held} AND NOT ({reset})"),
                    None => enter.clone(),
                };
                writeln!(out, "IF {sample} THEN {preset} := {}; IF {preset} < T#0ms THEN {preset} := T#0ms; END_IF; END_IF;", link.delay).unwrap();
                preset
            } else {
                link.delay.clone()
            };
            let condition = match q {
                "R" => continue,
                "N" => active.clone(),
                "P" | "P1" => enter.clone(),
                "P0" => leave.clone(),
                "L" => format!("{active} AND {elapsed} < {delay}"),
                "D" => format!("{active} AND {elapsed} >= {delay}"),
                "S" => format!("{requested} OR {active}"),
                "DS" => format!("{requested} OR ({active} AND {elapsed} >= {delay})"),
                "SD" | "SL" => {
                    let held = held?;
                    let timer = temps.new_var("WAIT", "TON");
                    writeln!(out, "{held} := ({held} OR {enter}) AND NOT ({reset});\n{timer}(IN := {held}, PT := {delay});").unwrap();
                    let expired = format!("{held} AND {timer}.ET >= {delay}");
                    if q == "SD" {
                        expired
                    } else {
                        writeln!(out, "IF {expired} THEN {held} := FALSE; {timer}(IN := FALSE, PT := {delay}); END_IF;").unwrap();
                        held
                    }
                }
                _ => return None,
            };
            if reset == "FALSE" {
                writeln!(out, "{requested} := {condition};").unwrap();
            } else {
                writeln!(out, "{requested} := ({condition}) AND NOT ({reset});").unwrap();
            }
            if out.len() > MAX_DOCUMENT {
                return None;
            }
            run.push(requested.as_str());
        }
        Some(any(run))
    }
}

fn any(conditions: Vec<&str>) -> String {
    if conditions.is_empty() {
        "FALSE".into()
    } else {
        conditions.join(" OR ")
    }
}

// Parse an action on its own so an unmatched END_IF cannot close the
// generated request guard and transfer control to unrelated statements.
fn action_body(text: &str) -> Option<()> {
    let source: Vec<_> = text.encode_utf16().collect();
    let mut tokens = Vec::new();
    lexer::lex(&source, &mut tokens);
    let rows = tokens.as_chunks::<{ lexer::STRIDE }>().0;
    if rows.last()?[0] != lexer::EOF {
        return None;
    }
    let mut tree = Vec::new();
    parser::parse(&source, &tokens, &mut tree, None);
    let mut i = 0;
    while i < rows.len() - 1 {
        let entry = *tree.get(i)?;
        if entry & FLAGS != STMT {
            return None;
        }
        i = tree[(entry & !FLAGS) as usize] as usize;
    }
    Some(())
}

pub fn sfc(text: &str, instances: &Symbols) -> Option<(String, String)> {
    let tokens = tokens(text)?;
    let reserved = tokens
        .iter()
        .filter(|t| t.kind == IDENT && t.value.starts_with("SFC_"))
        .map(|t| t.value.clone())
        .collect();
    let mut temps = Temps {
        instances,
        reserved,
        counts: HashMap::new(),
        declarations: "VAR\n".into(),
    };
    let chart = Reader(&tokens).read(&mut temps)?;
    let mut out = String::new();
    chart.transitions(&mut out, &mut temps)?;
    // Finish every request before an action can change a guard or return.
    let mut calls = Vec::new();
    for action in &chart.actions {
        let condition = chart.requests(&mut out, &mut temps, action)?;
        calls.push((action, condition));
    }
    for (action, condition) in calls {
        let body = chart.fragment(action.body)?;
        action_body(&body)?;
        writeln!(
            out,
            "IF {condition} THEN {} := TRUE;\n{body}\nEND_IF;",
            action.running
        )
        .unwrap();
    }
    temps.declarations.push_str("END_VAR\n");
    if out.len() + temps.declarations.len() > MAX_DOCUMENT {
        return None;
    }
    Some((temps.declarations, out))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn compiles(text: &str) -> bool {
        crate::Compiler::default()
            .compile(&text.encode_utf16().collect::<Vec<_>>())
            .is_some()
    }

    #[test]
    fn lowers_the_parallel_chart_with_sampled_time_and_step_properties() {
        let text = include_str!("../../../examples/plc/parallel.sfc");
        let (decls, body) = text.split_at(text.find("INITIAL_STEP").unwrap());
        let (vars, st) = sfc(body, &Symbols::new()).unwrap();
        assert!(vars.starts_with(
            "VAR\nSFC_REQ1 : BOOL;\nSFC_REQ2 : BOOL;\nSFC_X1 : BOOL;\nSFC_T1 : TIME;"
        ));
        assert!(st.contains("SFC_X3 AND NOT SFC_LEAVE3 AND SFC_X4 AND NOT SFC_LEAVE4"));
        assert!(st.contains("IF SFC_ENTER1 THEN SFC_PRESET1 := FEEDDELAY;"));
        assert!(st.contains("(SFC_T5 + T#0ms) >= T#1S"));
        assert!(compiles(&format!("{decls}\n{vars}{st}")));
        assert!(compiles(text));
    }

    #[test]
    fn stores_requests_before_actions_and_resets_pending_timers() {
        let body = "INITIAL_STEP Run : Start(SD,T#1s); Finish(SL,Delay); Flash(L,T#1s); END_STEP
            STEP Off : Start(R); Finish(R); Flash(DS,Delay); END_STEP
            TRANSITION FROM Run TO Off := Run.X; END_TRANSITION
            ACTION Start : RETURN; END_ACTION
            ACTION Finish : END_ACTION
            ACTION Flash : END_ACTION";
        let (vars, st) = sfc(body, &Symbols::new()).unwrap();
        assert!(st.contains("SFC_HELD1 := (SFC_HELD1 OR SFC_ENTER1) AND NOT (SFC_X2);"));
        assert!(st.contains("SFC_WAIT2(IN := FALSE, PT := SFC_PRESET1);"));
        assert!(st.find("SFC_REQ6 :=").unwrap() < st.find("RETURN").unwrap());
        assert!(compiles(&format!("VAR Delay : TIME; END_VAR\n{vars}{st}")));
    }

    #[test]
    fn refuses_invalid_topology_durations_and_escaping_fragments() {
        for body in [
            "STEP A : END_STEP",
            "INITIAL_STEP A : END_STEP STEP a : END_STEP",
            "INITIAL_STEP A : X(N); END_STEP",
            "INITIAL_STEP A : X(N); X(S); END_STEP ACTION X : END_ACTION",
            "INITIAL_STEP A : X(BAD); END_STEP ACTION X : END_ACTION",
            "INITIAL_STEP A : X(D,T#-1s); END_STEP ACTION X : END_ACTION",
            "INITIAL_STEP A : END_STEP TRANSITION FROM A TO B := TRUE; END_TRANSITION",
            "INITIAL_STEP A : END_STEP TRANSITION FROM (A,A) TO A := TRUE; END_TRANSITION",
            "INITIAL_STEP A : END_STEP TRANSITION FROM (A) TO A := TRUE; END_TRANSITION",
            "INITIAL_STEP A : END_STEP TRANSITION FROM A TO A := TRUE; X := FALSE; END_TRANSITION",
            "INITIAL_STEP A : END_STEP ACTION X : A.T := T#1s; END_ACTION",
            "INITIAL_STEP A : END_STEP ACTION X : F(Q => A.X); END_ACTION",
            "INITIAL_STEP A : END_STEP ACTION X : END_IF; X := FALSE; IF TRUE THEN END_ACTION",
        ] {
            assert!(sfc(body, &Symbols::new()).is_none(), "{body}");
        }
    }
}
