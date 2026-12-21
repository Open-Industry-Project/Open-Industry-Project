//! A single command queue owns each world. Blocking pipe reads run separately
//! so a paused simulation can sleep and the scheduler owns every live step.
use crate::world_motion::Publisher;
mod review;
use oip_world::session::Session;
use oip_world::compile_scene;
use serde_json::{Value, json};
use std::{
    io::{self, Read, Write},
    sync::mpsc::{self, RecvTimeoutError},
    time::{Duration, Instant},
};

const LIMIT: usize = 256 * 1024 * 1024;

fn read(input: &mut impl Read) -> Result<Value, String> {
    let mut len = [0; 4];
    input.read_exact(&mut len).map_err(|e| e.to_string())?;
    let n = u32::from_le_bytes(len) as usize;
    if n == 0 || n > LIMIT {
        return Err("invalid world packet size".into());
    }
    let mut bytes = vec![0; n];
    input.read_exact(&mut bytes).map_err(|e| e.to_string())?;
    serde_json::from_slice(&bytes).map_err(|e| e.to_string())
}

fn send(header: &Value, poses: &[f32]) -> Result<(), String> {
    send_frame(header, poses, &[])
}

pub(crate) fn send_frame(header: &Value, poses: &[f32], arenas: &[&[u8]]) -> Result<(), String> {
    let bytes = serde_json::to_vec(header).map_err(|e| e.to_string())?;
    let rows: &[u8] = bytemuck::cast_slice(poses);
    let total = 4 + bytes.len() + rows.len() + arenas.iter().map(|a| a.len()).sum::<usize>();
    if total > LIMIT {
        return Err("world reply exceeds the transport limit".into());
    }
    let mut out = io::stdout().lock();
    out.write_all(&(total as u32).to_le_bytes())
        .and_then(|_| out.write_all(&(bytes.len() as u32).to_le_bytes()))
        .and_then(|_| out.write_all(&bytes))
        .and_then(|_| out.write_all(rows))
        .and_then(|_| arenas.iter().try_for_each(|a| out.write_all(a)))
        .and_then(|_| out.flush())
        .map_err(|e| e.to_string())
}
fn post(header: Value) -> Result<(), String> {
    send(&header, &[])
}

#[cfg(windows)]
fn boost_worker_scheduling() {
    use std::mem::size_of;
    use windows_sys::Win32::System::Threading::{
        GetCurrentProcess, GetCurrentThread, PROCESS_POWER_THROTTLING_CURRENT_VERSION,
        PROCESS_POWER_THROTTLING_EXECUTION_SPEED, PROCESS_POWER_THROTTLING_STATE,
        ProcessPowerThrottling, SetProcessInformation, SetThreadPriority,
        THREAD_PRIORITY_ABOVE_NORMAL,
    };
    let state = PROCESS_POWER_THROTTLING_STATE {
        Version: PROCESS_POWER_THROTTLING_CURRENT_VERSION,
        ControlMask: PROCESS_POWER_THROTTLING_EXECUTION_SPEED,
        StateMask: 0,
    };
    // SAFETY: state matches ProcessPowerThrottling and current process/thread handles are valid.
    unsafe {
        SetProcessInformation(
            GetCurrentProcess(),
            ProcessPowerThrottling,
            (&raw const state).cast(),
            size_of::<PROCESS_POWER_THROTTLING_STATE>() as u32,
        );
        SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_ABOVE_NORMAL);
    }
}

pub fn run() -> Result<(), String> {
    #[cfg(windows)]
    boost_worker_scheduling();
    let (tx, rx) = mpsc::sync_channel(16);
    let wait = crate::ring::wake::Wait::new()?;
    let ready = wait.commands.clone();
    std::thread::spawn(move || {
        let mut input = io::stdin().lock();
        while let Ok(msg) = read(&mut input) {
            if tx.send(msg).is_err() {
                break;
            }
            ready.notify();
        }
        drop(tx);
        ready.notify();
    });
    let mut msg = rx.recv().map_err(|_| "missing world initialization")?;
    if msg["type"] == "review" {
        return review::serve(msg, rx);
    }
    let mut compiled = false;
    if msg["type"] == "compile" {
        let result = serde_json::from_slice(crate::CATALOG)
            .map_err(|e| format!("invalid embedded catalog: {e}"))
            .and_then(|plan| compile_scene(plan, &msg));
        match result {
            Ok(plan) => {
                msg["plan"] = plan;
                msg["type"] = "init".into();
                compiled = true;
            }
            Err(reason) => {
                post(json!({"type":"needsPlan", "reason":reason}))?;
                let scene = msg["scene"].take();
                msg = rx.recv().map_err(|_| "missing world bindings")?;
                msg["scene"] = scene;
            }
        }
    }
    let name = std::env::var("OIP_MOTION").map_err(|_| "missing motion channel")?;
    let mut session = match Publisher::open(&name).and_then(|motion| Session::start(msg, compiled, motion)) {
        Ok(session) => session,
        Err(reason) => return post(json!({"type":"unsupported","reason":reason})),
    };
    let mut heartbeat = Instant::now();
    loop {
        let delay = session.pump()?;
        if heartbeat.elapsed() >= Duration::from_secs(1) {
            post(json!({"type":"alive"}))?;
            heartbeat = Instant::now();
        }
        match wait.receive(&rx, delay, None) {
            Ok(cmd) => session.command(cmd)?,
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => return Ok(()),
        }
    }
}
