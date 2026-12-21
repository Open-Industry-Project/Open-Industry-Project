//! Supervised worker processes. Simulation and program compilation use
//! separate pipes so checking an edit never delays the simulation clock.
use crate::http::Request;
use std::{
    io::{Read, Write},
    path::PathBuf,
    process::{Child, ChildStdin, Command, Stdio},
    sync::{Mutex, mpsc},
    thread,
};
#[cfg(windows)]
use std::os::windows::{io::AsRawHandle, process::CommandExt};
#[cfg(windows)]
use windows_sys::Win32::{Foundation::CloseHandle, System::JobObjects::*};

struct Process {
    id: String,
    child: Child,
    input: mpsc::SyncSender<Vec<u8>>,
    #[cfg(windows)]
    job: isize,
}

impl Drop for Process {
    fn drop(&mut self) {
        #[cfg(windows)]
        // SAFETY: this handle is private to Process. The job also ends the
        // solver if the shell is killed before it can run destructors.
        unsafe {
            CloseHandle(self.job as _);
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[cfg(windows)]
fn supervise(child: &Child) -> Result<isize, String> {
    // SAFETY: the process handle is borrowed until assignment completes.
    unsafe {
        let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if job.is_null() {
            return Err(std::io::Error::last_os_error().to_string());
        }
        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            (&raw const limits).cast(),
            std::mem::size_of_val(&limits) as u32,
        ) == 0
            || AssignProcessToJobObject(job, child.as_raw_handle()) == 0
        {
            let err = std::io::Error::last_os_error();
            CloseHandle(job);
            return Err(err.to_string());
        }
        Ok(job as isize)
    }
}

fn commands(mut stdin: ChildStdin, queue: mpsc::Receiver<Vec<u8>>) {
    for bytes in queue {
        if stdin
            .write_all(&(bytes.len() as u32).to_le_bytes())
            .is_err()
            || stdin.write_all(&bytes).is_err()
        {
            break;
        }
    }
}

pub struct WorkerPort {
    exe: PathBuf,
    arg: &'static str,
    motion: Option<String>,
    state: Mutex<Option<Process>>,
}

impl WorkerPort {
    pub fn new(arg: &'static str, motion: Option<String>) -> Result<Self, String> {
        let name = if cfg!(windows) { "oip-headless.exe" } else { "oip-headless" };
        let exe = std::env::current_exe()
            .map_err(|e| e.to_string())?
            .with_file_name(name);
        if !exe.is_file() {
            return Err(format!("Missing {name}. Run npm run native:build."));
        }
        Ok(Self {
            exe,
            arg,
            motion,
            state: Mutex::new(None),
        })
    }

    fn start(&self, id: &str) -> Result<std::process::ChildStdout, String> {
        let mut state = self.state.lock().unwrap();
        *state = None;
        let mut cmd = Command::new(&self.exe);
        cmd.env("OIP_MOTION", self.motion.as_deref().unwrap_or_default())
            .arg(self.arg)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit());
        #[cfg(windows)]
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
        #[cfg(target_os = "linux")]
        {
            use std::os::unix::process::CommandExt;
            // SAFETY: prctl(PR_SET_PDEATHSIG) is async-signal-safe and kills the worker if parent dies.
            unsafe {
                cmd.pre_exec(|| {
                    libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL);
                    Ok(())
                });
            }
        }
        let mut child = cmd.spawn().map_err(|e| e.to_string())?;
        #[cfg(windows)]
        let job = supervise(&child).inspect_err(|_| {
            let _ = child.kill();
            let _ = child.wait();
        })?;
        let stdout = child.stdout.take().unwrap();
        let stdin = child.stdin.take().unwrap();
        let (input, queue) = mpsc::sync_channel(32);
        thread::spawn(move || commands(stdin, queue));
        *state = Some(Process {
            id: id.to_owned(),
            child,
            input,
            #[cfg(windows)]
            job,
        });
        Ok(stdout)
    }

    fn stop(&self, id: &str) {
        let mut state = self.state.lock().unwrap();
        if state.as_ref().is_some_and(|run| run.id == id) {
            *state = None;
        }
    }

    pub fn serve(&self, mut request: Request, cmd: &str, id: String) {
        let fail = |request, error: &str| super::host::reject(request, 400, error);
        if id.len() != 36 || !id.bytes().all(|v| v.is_ascii_hexdigit() || v == b'-') {
            return fail(request, "Invalid session");
        }
        match cmd {
            "world" => {
                if std::env::var("OIP_NATIVE_PLC").as_deref() == Ok("0") {
                    return fail(request, "Browser worker comparison requested");
                }
                let mut output = match self.start(&id) {
                    Ok(pipe) => pipe,
                    Err(e) => return fail(request, &e),
                };
                let _ = (|| -> std::io::Result<()> {
                    let mut out = request.stream(&[
                        ("Content-Type", "application/octet-stream"),
                        ("X-Content-Type-Options", "nosniff"),
                        ("Cache-Control", "no-store"),
                    ])?;
                    let mut buffer = vec![0; 64 * 1024];
                    loop {
                        let n = output.read(&mut buffer)?;
                        out.chunk(&buffer[..n])?;
                        if n == 0 {
                            return Ok(());
                        }
                    }
                })();
                return self.stop(&id);
            }
            "send" => {
                let Some(data) = request.body(super::host::MAX_BATCH).filter(|d| !d.is_empty()) else {
                    return fail(request, "Invalid worker request length");
                };
                let sender = self
                    .state
                    .lock()
                    .unwrap()
                    .as_ref()
                    .filter(|s| s.id == id)
                    .map(|s| s.input.clone());
                if !sender.is_some_and(|s| s.send(data).is_ok()) {
                    return fail(request, "Worker has stopped");
                }
            }
            "close" => self.stop(&id),
            _ => return fail(request, "Unknown worker request"),
        }
        request.respond(204, &[], b"");
    }
}
