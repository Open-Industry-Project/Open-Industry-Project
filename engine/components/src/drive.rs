use super::{Placement, Result, Value, json};
use std::f64::consts::PI;

struct Speed<'a> {
    speed: f64,
    rated: f64,
    tag: &'a str,
}

impl<'a> Placement<'a> {
    fn speed(&self, c: &Value) -> Result<Speed<'a>> {
        let speed = self.numeric(&c["speedParam"])?;
        Ok(Speed {
            speed,
            rated: self.optional_number(&c["ratedSpeedParam"], speed.abs())?,
            tag: self.optional_tag(&c["setpointTagParam"], "in", "REAL")?,
        })
    }

    fn velocity(&mut self, c: &Value) -> Result<(bool, Speed<'a>)> {
        let deck = match c.get("deck") {
            None => "",
            Some(value) => super::name(value).ok_or("Invalid deck name")?,
        };
        if !self.surfaces.insert(deck.to_owned()) {
            return Err(if deck.is_empty() {
                "Only one surfaceDrive or transfer without a deck per part".into()
            } else {
                format!("Multiple drives on deck {deck}")
            });
        }
        let metric = self.speed(c)?;
        if let Some(fpm) = c.get("fpm") {
            let other = self.speed(fpm)?;
            if *self.param(&fpm["enabledParam"], "boolean")? == true {
                return Ok((true, other));
            }
        }
        Ok((false, metric))
    }

    pub(super) fn drive(&mut self, c: &Value) -> Result<Value> {
        if c.get("runTagParam").is_some() && c.get("runFrom").is_some() {
            return Err("Choose either runTagParam or runFrom".into());
        }
        let surface = match c.get("surface") {
            None => "linear",
            Some(v) => v
                .as_str()
                .filter(|s| matches!(*s, "linear" | "roller" | "arc"))
                .ok_or("Invalid drive surface")?,
        };
        super::schema::deck(c)?;
        let (fpm, speed) = self.velocity(c)?;
        for (key, owner) in [
            ("skewParam", "roller"),
            ("widthParam", "arc"),
            ("innerRadiusParam", "arc"),
        ] {
            if surface != owner && c.get(key).is_some() {
                return Err(format!("A {surface} surface does not accept {key}"));
            }
        }
        let unit = if fpm { 0.00508 } else { 1. };
        let angle = if surface == "roller" {
            self.numeric(&c["skewParam"])? * PI / 180.
        } else {
            0.
        };
        let radius = if surface == "arc" {
            let inner = self.numeric(&c["innerRadiusParam"])?;
            let width = self.numeric(&c["widthParam"])?;
            let r = if inner > 0. { inner } else { 0.825 };
            (r + if width > 0. { width } else { 1.524 } / 2.).max(0.001)
        } else {
            1.
        };
        let mut row = json!({"kind":"surfaceDrive","surface":surface,"unit":unit,"fpm":fpm,
            "speedParam":c["speedParam"],"authored":speed.speed*unit,"rated":speed.rated*unit,
            "setpoint":speed.tag,"accelTime":self.optional_number(&c["accelTimeParam"],0.)?,
            "decelTime":self.optional_number(&c["decelTimeParam"],0.)?,
            "run":self.optional_tag(&c["runTagParam"],"in","BOOL")?,
            "running":self.optional_tag(&c["runningTagParam"],"out","BOOL")?,
            "velocity":self.optional_tag(&c["velocityTagParam"],"out","REAL")?,
            "sign":if self.switch(&c["reverseParam"])? {-1} else {1},
            "cos":libm::cos(angle),"sin":libm::sin(angle),"radius":radius});
        if let Some(deck) = c.get("deck") {
            row["deck"] = deck.clone();
            row["angle"] = self.optional_tag(&c["angleTagParam"], "in", "REAL")?.into();
            self.local(&mut row, c, "angle", "REAL")?;
        }
        if let Some(key) = c.get("runFrom") {
            row["runFrom"] = self.tag(key, "out", "BOOL")?.into();
        }
        if let Some(key) = c["fpm"].get("speedParam") {
            row["fpmSpeedParam"] = key.clone();
        }
        self.drive = Some(self.rows.len());
        Ok(row)
    }

    pub(super) fn encoder(&mut self, c: &Value) -> Result<()> {
        let drive = self
            .drive
            .filter(|_| !self.encoder)
            .ok_or("An encoder requires one preceding surfaceDrive and one encoder per part")?;
        self.encoder = true;
        if c.get("distanceTagParam").is_none() && c.get("pulseTagParam").is_none() {
            return Err("Encoder needs an output tag parameter".into());
        }
        if c.get("pulseTagParam").is_some() && c.get("pitchParam").is_none() {
            return Err("Encoder pulses need a pitchParam".into());
        }
        let unit = match c.get("pitchUnit") {
            None => 1.,
            Some(s) if *s == "m" => 1.,
            Some(s) if *s == "in" => 0.0254,
            _ => return Err("Invalid encoder pitchUnit".into()),
        };
        let pitch = self.optional_number(&c["pitchParam"], 1.)?;
        let distance = self.optional_tag(&c["distanceTagParam"], "out", "REAL")?;
        let pulse = self.optional_tag(&c["pulseTagParam"], "out", "BOOL")?;
        if !distance.is_empty() || !pulse.is_empty() {
            self.rows[drive]["encoder"] = json!({"encoderKey":distance,"pulseKey":pulse,
                "pitch":(if pitch>0. {pitch} else {1.})*unit});
        }
        Ok(())
    }

    pub(super) fn link_motion(&mut self, kind: &str, c: &Value) -> Result<Value> {
        let joint = self.command(c)?;
        let initial = self.param(&c["activeParam"], "boolean")?;
        let mut row = json!({"kind":kind,"joint":joint,"initial":initial,"hand":c["activeParam"]});
        if kind == "gate" {
            let degrees = PI / 180.;
            row["tag"] = self.tag(&c["tagParam"], "out", "BOOL")?.into();
            row["stroke"] = (self.numeric(&c["angleParam"])? * degrees).into();
            row["rate"] = (self.numeric(&c["speedParam"])? * degrees).into();
            row["nc"] = self.switch(&c["normallyClosedParam"])?.into();
        } else {
            let stroke = c["stroke"]
                .as_f64()
                .filter(|x| *x > 0.)
                .ok_or("Expected positive transfer stroke")?;
            let (fpm, speed) = self.velocity(c)?;
            row["tag"] = self.tag(&c["tagParam"], "in", "BOOL")?.into();
            row["stroke"] = stroke.into();
            row["rate"] = (stroke / self.numeric(&c["timeParam"])?.max(0.01)).into();
            row["fpm"] = fpm.into();
            row["speed"] = speed.speed.into();
            row["setpoint"] = speed.tag.into();
            row["speedParam"] = c["speedParam"].clone();
            if let Some(key) = c["fpm"].get("speedParam") {
                row["fpmSpeedParam"] = key.clone();
            }
        }
        Ok(row)
    }
}
