//! The few things this app needs from Windows itself.

use std::fs::{File, OpenOptions};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::io::Write;
use std::os::windows::process::CommandExt;
use std::path::Path;
use std::process::Command;
use std::ptr::null;
use std::sync::{Mutex, PoisonError};
use std::time::{SystemTime, UNIX_EPOCH};

use tauri::Url;
use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS, HANDLE};
use windows_sys::Win32::Security::Cryptography::{BCryptGenRandom, BCRYPT_USE_SYSTEM_PREFERRED_RNG};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK,
};
use windows_sys::Win32::System::Threading::{CreateMutexW, GetCurrentProcess, CREATE_NO_WINDOW};
use windows_sys::Win32::UI::WindowsAndMessaging::{FindWindowW, IsIconic, SetForegroundWindow, ShowWindow, SW_RESTORE};

/// The log is started anew above this size.
const MAX_LOG_BYTES: u64 = 2 * 1024 * 1024;

static LOG: Mutex<Option<File>> = Mutex::new(None);

pub fn start_log(file: &Path) {
    let is_large = std::fs::metadata(file).is_ok_and(|m| m.len() > MAX_LOG_BYTES);
    let opened = OpenOptions::new().create(true).append(!is_large).write(true).truncate(is_large).open(file);
    *LOG.lock().unwrap_or_else(PoisonError::into_inner) = opened.ok();
}

pub fn log(message: &str) {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or_default();
    if let Some(file) = LOG.lock().unwrap_or_else(PoisonError::into_inner).as_mut() {
        let _ = writeln!(file, "{now} {message}");
    }
}

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain([0]).collect()
}

pub struct Instance(HANDLE);

impl Drop for Instance {
    fn drop(&mut self) {
        // SAFETY: the handle was opened by claim_single_instance and is closed once.
        unsafe { CloseHandle(self.0) };
    }
}

/// None when the app already runs for this data folder; its window then comes to the front.
pub fn claim_single_instance(data: &Path, title: &str) -> Option<Instance> {
    let mut hash = DefaultHasher::new();
    data.hash(&mut hash);
    let name = wide(&format!("Local\\iPhone AI {:016x}", hash.finish()));
    // SAFETY: plain Win32 calls with NUL-terminated strings that outlive them.
    unsafe {
        let mutex = CreateMutexW(null(), 0, name.as_ptr());
        if GetLastError() != ERROR_ALREADY_EXISTS {
            return Some(Instance(mutex));
        }
        CloseHandle(mutex);
        let window = FindWindowW(wide("Tauri Window").as_ptr(), wide(title).as_ptr());
        if !window.is_null() {
            if IsIconic(window) != 0 {
                ShowWindow(window, SW_RESTORE);
            }
            SetForegroundWindow(window);
        }
    }
    None
}

/// Puts this process into a job that Windows ends together with it, also after a
/// crash; children belong to the job automatically.
pub fn end_children_with_this_process() {
    // SAFETY: the structure is plain data and lives through the call. The job handle is
    // left open on purpose: Windows closes it when this process ends.
    let ok = unsafe {
        let job = CreateJobObjectW(null(), null());
        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        debug_assert_eq!(limits.BasicLimitInformation.LimitFlags & JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK, 0);
        !job.is_null()
            && SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                (&raw const limits).cast(),
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            ) != 0
            && AssignProcessToJobObject(job, GetCurrentProcess()) != 0
    };
    if !ok {
        log("could not create the job object; a crash may leave processes behind");
    }
}

/// 32 random bytes as hex: the secret with which only this window signs in.
pub fn random_token() -> Option<String> {
    let mut bytes = [0u8; 32];
    // SAFETY: the buffer is as long as stated.
    let status = unsafe {
        BCryptGenRandom(std::ptr::null_mut(), bytes.as_mut_ptr(), bytes.len() as u32, BCRYPT_USE_SYSTEM_PREFERRED_RNG)
    };
    (status == 0).then(|| bytes.iter().map(|b| format!("{b:02x}")).collect())
}

/// A program without a console window.
pub fn hidden(program: &Path) -> Command {
    let mut command = Command::new(program);
    command.creation_flags(CREATE_NO_WINDOW);
    command
}

fn system_program(name: &str) -> std::path::PathBuf {
    let windows = std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into());
    Path::new(&windows).join(name)
}

/// Web addresses only.
pub fn open_in_browser(url: &Url) {
    if matches!(url.scheme(), "http" | "https") {
        let _ = hidden(&system_program("System32\\rundll32.exe"))
            .args(["url.dll,FileProtocolHandler", url.as_str()])
            .spawn();
    }
}

pub fn show_in_explorer(file: &Path) {
    let _ = Command::new(system_program("explorer.exe")).raw_arg(format!("/select,\"{}\"", file.display())).spawn();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tokens_are_long_and_differ() {
        let (a, b) = (random_token().unwrap(), random_token().unwrap());
        assert_eq!(a.len(), 64);
        assert_ne!(a, b);
    }

    #[test]
    fn a_second_instance_for_the_same_data_is_refused() {
        let title = "iPhone AI test window that does not exist";
        let first = claim_single_instance(Path::new("C:\\test-a"), title);
        assert!(first.is_some());
        assert!(claim_single_instance(Path::new("C:\\test-a"), title).is_none());
        assert!(claim_single_instance(Path::new("C:\\test-b"), title).is_some());
        drop(first);
        assert!(claim_single_instance(Path::new("C:\\test-a"), title).is_some());
    }
}
