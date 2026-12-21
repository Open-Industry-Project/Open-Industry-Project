//! A bounded bench trace. No readbacks, formatting or file I/O in the draw loop.
use crate::ring::{Data, milliseconds, ticks};
use std::{
    collections::VecDeque,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

#[cfg(windows)]
#[derive(Clone, Copy, Debug)]
pub(crate) struct DwmTiming {
    pub vblank_qpc: i64,
    pub period: Duration,
}

#[cfg(windows)]
pub(crate) fn dwm_timing() -> Option<DwmTiming> {
    use windows::Win32::{
        Foundation::HWND,
        Graphics::Dwm::{DWM_TIMING_INFO, DwmGetCompositionTimingInfo},
    };
    let mut info = DWM_TIMING_INFO {
        cbSize: std::mem::size_of::<DWM_TIMING_INFO>() as u32,
        ..Default::default()
    };
    // SAFETY: cbSize matches DWM_TIMING_INFO; null HWND queries the desktop composition clock.
    unsafe { DwmGetCompositionTimingInfo(HWND::default(), &mut info) }.ok()?;
    if info.qpcRefreshPeriod == 0 || info.qpcVBlank == 0 {
        return None;
    }
    let qpc_ms = milliseconds(info.qpcRefreshPeriod as i64);
    let rate_ms = if info.rateRefresh.uiNumerator > 0 && info.rateRefresh.uiDenominator > 0 {
        1000. * f64::from(info.rateRefresh.uiDenominator) / f64::from(info.rateRefresh.uiNumerator)
    } else {
        qpc_ms
    };
    let period_ms = if (1.0..=100.0).contains(&rate_ms) {
        rate_ms
    } else if (1.0..=100.0).contains(&qpc_ms) {
        qpc_ms
    } else {
        return None;
    };
    Some(DwmTiming {
        vblank_qpc: info.qpcVBlank as i64,
        period: Duration::from_secs_f64(period_ms / 1000.),
    })
}

#[cfg(windows)]
fn dwm_matches(nominal: Option<Duration>, dwm: Duration) -> bool {
    let Some(nominal) = nominal else {
        return true;
    };
    let n = nominal.as_secs_f64();
    let d = dwm.as_secs_f64();
    n > 0. && (d - n).abs() <= n * 0.05
}

/// Refine a monitor's reported refresh period with DWM's rational timing when
/// they belong to the same refresh rate.
pub(crate) fn exact_refresh_ms(nominal_ms: f64) -> f64 {
    #[cfg(windows)]
    if nominal_ms > 0.
        && let Some(dwm) = dwm_timing()
        && dwm_matches(Some(Duration::from_secs_f64(nominal_ms / 1000.)), dwm.period)
    {
        return dwm.period.as_secs_f64() * 1000.;
    }
    nominal_ms
}

/// Smallest `vblank + phase + k * period` at or after `max(now, started + guard)`.
/// `vblank_offset_ns` is the signed offset from `now` to a DWM VBlank.
fn phase_locked_next(
    started: Instant,
    now: Instant,
    vblank_offset_ns: i64,
    period: Duration,
) -> Instant {
    let p = period.as_nanos().max(1) as i128;
    let phase = (period / 20).min(Duration::from_micros(500)).as_nanos() as i128;
    // Only guard past the phase offset after an early wakeup, so a draw that
    // started a few milliseconds before VBlank does not skip the next refresh.
    let guard = (period / 8).min(Duration::from_millis(1));
    let min_target = now.max(started + guard);
    let min_ns = min_target.saturating_duration_since(now).as_nanos() as i128;
    let anchor_ns = i128::from(vblank_offset_ns) + phase;
    let diff = min_ns - anchor_ns;
    let k = diff.div_euclid(p) + i128::from(diff.rem_euclid(p) != 0);
    let wait_ns = (anchor_ns + k * p).max(0) as u64;
    now + Duration::from_nanos(wait_ns)
}

/// Snap a monotonic QPC timestamp onto the nearest DWM VBlank grid boundary
/// at or before `now_qpc + early_ticks`, removing wakeup and IPC jitter.
fn snap_display_qpc(now_qpc: i64, vblank_qpc: i64, period_ticks: i64, early_ticks: i64) -> i64 {
    if period_ticks <= 0 {
        return now_qpc;
    }
    let delta = now_qpc.wrapping_sub(vblank_qpc);
    if milliseconds(delta).abs() >= 5_000. {
        return now_qpc;
    }
    let k = i128::from(delta.saturating_add(early_ticks)).div_euclid(i128::from(period_ticks));
    vblank_qpc.wrapping_add((k * i128::from(period_ticks)) as i64)
}

// Live editor updates and autonomous motion share one display deadline.
pub(super) struct Refresh {
    pub period: Duration,
    pub next: Instant,
    nominal_ns: Arc<AtomicU64>,
    dwm_anchor: Option<(i64, i64)>,
    pub pending: Option<(Stamp, Duration)>,
}

impl Refresh {
    pub fn new(nominal_ns: Arc<AtomicU64>) -> Self {
        let now = Instant::now();
        let initial = nominal_ns.load(Ordering::Relaxed);
        let nominal = (1_000_000..=100_000_000)
            .contains(&initial)
            .then(|| Duration::from_nanos(initial));
        let period = nominal.unwrap_or_else(|| Duration::from_secs_f64(1. / 60.));
        #[cfg(windows)]
        let dwm_anchor = dwm_timing().and_then(|timing| {
            dwm_matches(nominal, timing.period)
                .then(|| (timing.vblank_qpc, crate::ring::ms_to_ticks(timing.period.as_secs_f64() * 1000.)))
        });
        #[cfg(not(windows))]
        let dwm_anchor = None;
        Self {
            period,
            next: now,
            nominal_ns,
            dwm_anchor,
            pending: None,
        }
    }

    /// Nearest DWM VBlank boundary for the frame being encoded, or `now_qpc`
    /// when desktop composition timing is unavailable.
    pub fn display_qpc(&self, now_qpc: i64) -> i64 {
        let Some((vblank_qpc, period_ticks)) = self.dwm_anchor else {
            return now_qpc;
        };
        let early = crate::ring::ms_to_ticks(self.early_wake().as_secs_f64() * 1000.);
        snap_display_qpc(now_qpc, vblank_qpc, period_ticks, early)
    }

    fn camera_interval(&self) -> Duration {
        self.period + self.period / 4
    }

    /// Tolerance for early OS timer wakeups so a wakeup slightly before `next`
    /// still presents for this refresh instead of sleeping another tick.
    pub fn early_wake(&self) -> Duration {
        (self.period / 16).min(Duration::from_micros(400))
    }

    /// The renderer already holds the edits. Keep only the latest baseline,
    /// but count the CPU time of every update that contributed to this draw.
    pub fn defer(&mut self, now: Instant, stamp: Stamp, edits: Duration) -> bool {
        if now >= self.next || self.next - now > self.camera_interval() {
            return false;
        }
        let prior = self.pending.map_or(Duration::ZERO, |(_, cost)| cost);
        self.pending = Some((stamp, edits + prior));
        true
    }

    pub fn submitted(
        &mut self,
        before_acquire: Instant,
        after_acquire: Instant,
        now: Instant,
        camera_changed: bool,
        fifo: bool,
    ) {
        let raw = self.nominal_ns.load(Ordering::Relaxed);
        let nominal = (1_000_000..=100_000_000)
            .contains(&raw)
            .then(|| Duration::from_nanos(raw));
        if let Some(nominal) = nominal {
            self.period = nominal;
        }
        #[cfg(windows)]
        let dwm = dwm_timing().and_then(|timing| {
            if !dwm_matches(nominal, timing.period) {
                self.dwm_anchor = None;
                return None;
            }
            let period_ticks = crate::ring::ms_to_ticks(timing.period.as_secs_f64() * 1000.);
            self.dwm_anchor = Some((timing.vblank_qpc, period_ticks));
            let delta_ms = milliseconds(timing.vblank_qpc.wrapping_sub(ticks()));
            (delta_ms.abs() < 5_000.).then_some((timing.period, (delta_ms * 1_000_000.).round() as i64))
        });
        #[cfg(not(windows))]
        let dwm: Option<(Duration, i64)> = None;
        self.advance(before_acquire, after_acquire, now, camera_changed, fifo, dwm);
    }

    fn advance(
        &mut self,
        before_acquire: Instant,
        after_acquire: Instant,
        now: Instant,
        camera_changed: bool,
        fifo: bool,
        dwm: Option<(Duration, i64)>,
    ) {
        // Camera draws are immediate. Give the next one a quarter refresh
        // of jitter before autonomous motion resumes. Otherwise a slightly
        // late camera packet draws the same pose twice in quick succession.
        if camera_changed {
            self.next = after_acquire + self.camera_interval();
            return;
        }
        if let Some((period, vblank_offset_ns)) = dwm {
            self.period = period;
            self.next = phase_locked_next(before_acquire, now, vblank_offset_ns, period);
            return;
        }
        // Under FIFO without DWM timing, a blocking acquire marks a VBlank.
        if fifo && after_acquire.saturating_duration_since(before_acquire) > Duration::from_millis(2) {
            self.next = after_acquire + self.period;
            return;
        }
        // Keep phase through small early wakes and small late timer delays.
        if before_acquire >= self.next {
            if before_acquire - self.next > self.period / 2 {
                self.next = before_acquire;
            }
        } else if self.next - before_acquire > self.period / 4 {
            self.next = before_acquire;
        }
        self.next += self.period;
    }
}

#[derive(Clone, Copy, Default)]
pub(super) struct Stamp {
    pub id: u32,
    pub stream: u32,
    pub published: i64,
    pub previous: i64,
    pub scheduled: i64,
    pub prev_scheduled: i64,
    pub cadence_ms: f64,
    pub time: f64,
    pub visual: f64,
    pub delay_ms: f64,
}

impl From<&Data> for Stamp {
    fn from(data: &Data) -> Self {
        Self {
            id: data.id,
            stream: data.layout,
            published: data.published,
            previous: data.previous,
            scheduled: data.scheduled,
            prev_scheduled: data.prev_scheduled,
            cadence_ms: data.cadence_ms,
            time: data.sim_time,
            visual: data.sim_time,
            delay_ms: 0.,
        }
    }
}

struct Frame {
    at: i64,
    stamp: Stamp,
    autonomous: bool,
    acquire: Duration,
    cpu: Duration,
    present: Duration,
    submitted: Option<u32>,
    display: Option<(u32, u32, u32, i64)>,
}

#[derive(Default)]
pub(super) struct Trace {
    frames: VecDeque<Frame>,
    discarded: usize,
    pub misses: usize,
    pub wakes: usize,
}

impl Trace {
    pub fn record(
        &mut self,
        surface: &wgpu::Surface,
        stamp: Stamp,
        autonomous: bool,
        acquire: Duration,
        cpu: Duration,
        present: Duration,
    ) {
        let at = ticks();
        #[cfg(windows)]
        let (submitted, display) = {
            // SAFETY: the configured DX12 surface owns this chain throughout
            // the query. Neither a resize nor a present can run concurrently.
            let chain =
                unsafe { surface.as_hal::<wgpu::hal::api::Dx12>() }.and_then(|s| s.swap_chain());
            let submitted = chain
                .as_ref()
                .and_then(|s| unsafe { s.GetLastPresentCount().ok() });
            let display = chain.and_then(|s| {
                let mut stats = Default::default();
                unsafe { s.GetFrameStatistics(&mut stats).ok()? };
                (stats.SyncQPCTime > 0).then_some((
                    stats.PresentCount,
                    stats.PresentRefreshCount,
                    stats.SyncRefreshCount,
                    stats.SyncQPCTime,
                ))
            });
            (submitted, display)
        };
        #[cfg(not(windows))]
        let (submitted, display) = {
            let _ = surface;
            (None, None)
        };
        if self.frames.len() == 8192 {
            self.frames.pop_front();
            self.discarded += 1;
        }
        self.frames.push_back(Frame {
            at,
            stamp,
            autonomous,
            acquire,
            cpu,
            present,
            submitted,
            display,
        });
    }

    pub fn drain(&mut self, ring: &mut crate::ring::Ring) -> Result<Vec<u8>, String> {
        let now = milliseconds(ticks());
        let (periods, busy, lost) = ring.timings();
        let ms = |d: Duration| d.as_secs_f64() * 1000.;
        let frames: Vec<_> = self.frames.drain(..).map(|f| {
            let s = f.stamp;
            serde_json::json!({
                "at":milliseconds(f.at), "acquire":ms(f.acquire), "cpu":ms(f.cpu),
                "present":ms(f.present), "autonomous":f.autonomous, "submitted":f.submitted,
                "display":f.display.map(|(id, refresh, sync, qpc)| (id,refresh,sync,milliseconds(qpc))),
                "id":s.id, "stream":s.stream, "sim":s.time, "delay":s.delay_ms,
                "visual":(s.id!=0).then_some(s.visual),
                "age":(s.id!=0).then(|| milliseconds(f.at-s.published)),
                "period":(s.previous!=0).then(|| milliseconds(s.published-s.previous))
            })
        }).collect();
        let result = serde_json::json!({
            "now":now, "frames":frames, "discarded":self.discarded + lost,
            "periods":periods, "busy":busy,
            "misses":self.misses, "wakes":self.wakes
        });
        *self = Self::default();
        serde_json::to_vec(&result).map_err(|e| e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_refresh() -> Refresh {
        Refresh::new(Arc::new(AtomicU64::new(0)))
    }

    #[test]
    fn camera_jitter_does_not_trigger_an_autonomous_draw_between_updates() {
        let mut refresh = test_refresh();
        let start = refresh.next;
        for i in 0..8u32 {
            let input = start + refresh.period * i + Duration::from_millis(2) * (i % 2);
            if i != 0 {
                assert!(input < refresh.next);
            }
            refresh.advance(input, input, input, true, false, None);
            assert!(refresh.defer(input, Stamp::default(), Duration::ZERO));
            refresh.pending = None;
        }
        let resume = refresh.next;
        let tick = resume + Duration::from_millis(1);
        refresh.advance(tick, tick, tick, false, false, None);
        assert_eq!(refresh.next, resume + refresh.period);
    }

    #[test]
    fn early_editor_frames_share_the_next_deadline() {
        let mut refresh = test_refresh();
        let start = refresh.next;
        refresh.next += refresh.period;
        let cost = Duration::from_millis(1);
        for id in [1, 2] {
            let stamp = Stamp {
                id,
                ..Stamp::default()
            };
            assert!(refresh.defer(start + cost * id, stamp, cost));
        }
        assert_eq!(refresh.next, start + refresh.period);
        let (stamp, edits) = refresh.pending.take().unwrap();
        assert_eq!(stamp.id, 2);
        assert_eq!(edits, cost * 2);
        assert!(!refresh.defer(refresh.next, stamp, cost));
        assert!(!refresh.defer(refresh.next + cost, stamp, cost));
        assert!(refresh.pending.is_none());
    }

    #[test]
    fn dwm_phase_lock_targets_next_vblank_regardless_of_anchor_sign() {
        let mut refresh = test_refresh();
        let period = Duration::from_nanos(16_683_333);
        let v0 = Instant::now();
        let started = v0 + Duration::from_micros(500);
        let now = v0 + Duration::from_millis(2);
        // Past VBlank anchor (-2 ms from now).
        refresh.advance(started, started, now, false, false, Some((period, -2_000_000)));
        let expected = v0 + period + Duration::from_micros(500);
        assert_eq!(refresh.next, expected);

        // Upcoming VBlank anchor (+14.683333 ms from now) gives the same target.
        let upcoming = period.as_nanos() as i64 - 2_000_000;
        refresh.advance(started, started, now, false, false, Some((period, upcoming)));
        assert_eq!(refresh.next, expected);

        // An early wakeup with a fast draw still targets the following VBlank.
        let early = v0 + Duration::from_micros(100);
        let fast_now = v0 + Duration::from_micros(350);
        refresh.advance(early, early, fast_now, false, false, Some((period, -350_000)));
        assert_eq!(refresh.next, expected);

        // A frame that overran one VBlank targets the VBlank after the next.
        let late_now = v0 + period + Duration::from_millis(2);
        refresh.advance(started, started, late_now, false, false, Some((period, -2_000_000)));
        assert_eq!(refresh.next, v0 + period * 2 + Duration::from_micros(500));

        // A draw starting 2.5 ms before VBlank still targets the immediately following VBlank.
        let pre_vblank = v0 + period - Duration::from_micros(2_500);
        let finished = v0 + period - Duration::from_micros(1_200);
        refresh.advance(pre_vblank, pre_vblank, finished, false, false, Some((period, 1_200_000)));
        assert_eq!(refresh.next, v0 + period + Duration::from_micros(500));
    }

    #[test]
    fn display_qpc_snaps_wakeup_jitter_onto_vblank_grid() {
        let period = crate::ring::ms_to_ticks(16.6792);
        let early = crate::ring::ms_to_ticks(0.4);
        let v0 = crate::ring::ms_to_ticks(10_000.);
        assert_eq!(snap_display_qpc(v0 + crate::ring::ms_to_ticks(0.5), v0, period, early), v0);
        assert_eq!(
            snap_display_qpc(v0 + period - crate::ring::ms_to_ticks(0.3), v0, period, early),
            v0 + period
        );
        assert_eq!(
            snap_display_qpc(v0 + period * 2 + crate::ring::ms_to_ticks(3.5), v0, period, early),
            v0 + period * 2
        );
    }

    #[test]
    fn early_wake_keeps_phase_and_fifo_anchors_to_blocking_acquire() {
        let mut refresh = test_refresh();
        let base = refresh.next + refresh.period;
        refresh.next = base;
        let early = base - Duration::from_micros(300);
        refresh.advance(early, early, early, false, false, None);
        assert_eq!(refresh.next, base + refresh.period);

        // Under FIFO without DWM, a blocking acquire marks the observed VBlank.
        let before = base + refresh.period;
        let after = before + Duration::from_millis(9);
        let done = after + Duration::from_millis(1);
        refresh.advance(before, after, done, false, true, None);
        assert_eq!(refresh.next, after + refresh.period);
    }
}
