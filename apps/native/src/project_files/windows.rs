use crate::ring::wake::Event;
use std::{
    ffi::OsStr,
    io::Error,
    os::windows::{ffi::OsStrExt, io::AsRawHandle},
    path::PathBuf,
    sync::{Arc, atomic::{AtomicBool, Ordering}, mpsc},
    thread::{self, JoinHandle},
};
use windows_sys::Win32::{
    Foundation::{INVALID_HANDLE_VALUE, WAIT_OBJECT_0, WAIT_TIMEOUT},
    Storage::FileSystem::{
        FILE_NOTIFY_CHANGE_DIR_NAME, FILE_NOTIFY_CHANGE_FILE_NAME, FILE_NOTIFY_CHANGE_LAST_WRITE,
        FILE_NOTIFY_CHANGE_SIZE, FindCloseChangeNotification, FindFirstChangeNotificationW,
        FindNextChangeNotification,
    },
    System::Threading::{INFINITE, WaitForMultipleObjects, WaitForSingleObject},
};
use windows::{
    Win32::{
        Foundation::{ERROR_CANCELLED, HWND},
        System::Com::{
            CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, CoCreateInstance, CoInitializeEx,
            CoTaskMemFree, CoUninitialize,
        },
        UI::Shell::{
            FOLDERID_Documents, FOLDERID_Downloads, FOS_FORCEFILESYSTEM, FOS_NOCHANGEDIR, FOS_PATHMUSTEXIST,
            FOS_PICKFOLDERS, FileOpenDialog, IFileOpenDialog, KF_FLAG_DEFAULT,
            SHGetKnownFolderPath, SIGDN_FILESYSPATH,
        },
    },
    core::{GUID, PWSTR, Result},
};

// SAFETY: the caller passes a shell-allocated, null-terminated path and relinquishes it.
unsafe fn shell_path(ptr: PWSTR) -> Result<PathBuf> {
    unsafe {
        let name = ptr.to_string();
        CoTaskMemFree(Some(ptr.0.cast()));
        Ok(PathBuf::from(name?))
    }
}

fn folder(id: &GUID) -> Result<PathBuf> {
    // SAFETY: request the current user's known folder and release the returned buffer.
    unsafe { shell_path(SHGetKnownFolderPath(id, KF_FLAG_DEFAULT, None)?) }
}

pub fn documents() -> Result<PathBuf> {
    folder(&FOLDERID_Documents)
}

pub fn downloads() -> Result<PathBuf> {
    folder(&FOLDERID_Downloads)
}

/// Ask for a folder, in a dialog that belongs to the window. It can leave hidden
/// windows behind, which go with their thread, so call this on one of its own.
pub fn pick(owner: isize) -> Result<Option<PathBuf>> {
    // SAFETY: this thread owns a fresh STA. Release all interfaces before leaving it.
    unsafe {
        CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok()?;
        let result = (|| {
            let dialog: IFileOpenDialog =
                CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER)?;
            dialog.SetOptions(
                FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST | FOS_NOCHANGEDIR,
            )?;
            if let Err(e) = dialog.Show(Some(HWND(owner as _))) {
                if e.code() == ERROR_CANCELLED.to_hresult() {
                    return Ok(None);
                }
                return Err(e);
            }
            shell_path(dialog.GetResult()?.GetDisplayName(SIGDN_FILESYSPATH)?).map(Some)
        })();
        CoUninitialize();
        result
    }
}

/// Windows also reports a change when the thread that asked for it ends, so the
/// watch has a thread of its own. It notices a save that leaves the stamp as it was.
pub struct Watch {
    pub root: String,
    changed: Arc<AtomicBool>,
    stop: Event,
    thread: Option<JoinHandle<()>>,
}

impl Watch {
    pub fn new(root: &str) -> std::io::Result<Self> {
        let name: Vec<u16> = OsStr::new(root).encode_wide().chain([0]).collect();
        let flags = FILE_NOTIFY_CHANGE_DIR_NAME
            | FILE_NOTIFY_CHANGE_FILE_NAME
            | FILE_NOTIFY_CHANGE_LAST_WRITE
            | FILE_NOTIFY_CHANGE_SIZE;
        let (changed, stop) = (Arc::new(AtomicBool::new(false)), Event::new(None).map_err(Error::other)?);
        let (seen, end) = (changed.clone(), stop.clone());
        let (started, start) = mpsc::channel();
        let thread = thread::Builder::new().name("folder watch".into()).spawn(move || {
            // SAFETY: name is a live null-terminated Windows path. Both handles stay open until the loop ends.
            unsafe {
                let change = FindFirstChangeNotificationW(name.as_ptr(), 1, flags);
                let failed = change == INVALID_HANDLE_VALUE;
                let _ = started.send(if failed { Err(Error::last_os_error()) } else { Ok(()) });
                if failed {
                    return;
                }
                let stop = end.0.as_raw_handle();
                while WaitForMultipleObjects(2, [stop, change].as_ptr(), 0, INFINITE) == WAIT_OBJECT_0 + 1 {
                    seen.store(true, Ordering::Release);
                    // Many files can change at once. Windows keeps what happens meanwhile.
                    if WaitForSingleObject(stop, 100) != WAIT_TIMEOUT || FindNextChangeNotification(change) == 0 {
                        break;
                    }
                }
                FindCloseChangeNotification(change);
            }
        })?;
        start.recv().map_err(Error::other)??;
        Ok(Self { root: root.into(), changed, stop, thread: Some(thread) })
    }

    pub fn ended(&self) -> bool {
        self.thread.as_ref().is_none_or(JoinHandle::is_finished)
    }

    pub fn changed(&self) -> std::io::Result<bool> {
        if self.ended() {
            return Err(Error::other("The folder can no longer be watched"));
        }
        Ok(self.changed.swap(false, Ordering::AcqRel))
    }
}

impl Drop for Watch {
    fn drop(&mut self) {
        self.stop.notify();
        let _ = self.thread.take().map(JoinHandle::join);
    }
}
