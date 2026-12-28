//! Starts WebDriverAgent on the iPhone whenever one is plugged in, with go-ios
//! (go-ios\ios.exe next to this program, a separate MIT-licensed tool).
//!
//! `<data>\iphone-connection.json` names the user's own WebDriverAgent:
//! `{"bundleId": "….xctrunner"}`. Without that file nothing is started, and the
//! iPhone can still be connected by hand (docs/SETUP.md).

use std::path::PathBuf;
use std::process::{Child, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use crate::{system, Paths};

/// How often it looks for an iPhone.
const LOOK_EVERY: Duration = Duration::from_secs(3);
/// go-ios opens its tunnel about a second after it sees the iPhone.
const TUNNEL_LEAD: Duration = Duration::from_secs(3);
const FIRST_RETRY: Duration = Duration::from_secs(5);
const LONGEST_RETRY: Duration = Duration::from_secs(60);
/// A connection that lasted this long was a good one: the next retry comes soon.
const HEALTHY: Duration = Duration::from_secs(30);

pub struct PhoneConnection {
    quitting: Arc<AtomicBool>,
    worker: Mutex<Option<JoinHandle<()>>>,
}

impl PhoneConnection {
    pub fn start(paths: Arc<Paths>) -> Self {
        let quitting = Arc::new(AtomicBool::new(false));
        let config = std::fs::read(paths.data.join("iphone-connection.json")).ok();
        let bundle_id = config.as_deref().and_then(bundle_id);
        let program = paths.app.join("go-ios").join("ios.exe");
        let worker = match bundle_id {
            Some(bundle_id) if program.is_file() => {
                // go-ios keeps an identity file in the folder it runs in.
                let folder = paths.data.join("go-ios");
                let _ = std::fs::create_dir_all(&folder);
                let me = Worker { program, folder, bundle_id, quitting: Arc::clone(&quitting) };
                Some(thread::spawn(move || me.run()))
            }
            _ => {
                system::log("the iPhone connection is not set up; WebDriverAgent has to be started by hand");
                None
            }
        };
        Self { quitting, worker: Mutex::new(worker) }
    }

    /// Ends WebDriverAgent on the iPhone, then the tunnel.
    pub fn shutdown(&self) {
        self.quitting.store(true, Ordering::SeqCst);
        if let Some(worker) = self.worker.lock().unwrap_or_else(PoisonError::into_inner).take() {
            let _ = worker.join();
        }
    }
}

/// Only what a bundle id can contain: it becomes a program argument.
fn bundle_id(config: &[u8]) -> Option<String> {
    let value: serde_json::Value = serde_json::from_slice(config).ok()?;
    let id = value.get("bundleId")?.as_str()?;
    let is_valid = !id.starts_with('-')
        && id.len() <= 200
        && id.contains('.')
        && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-');
    is_valid.then(|| id.to_owned())
}

fn has_device(list: &str) -> bool {
    let value =
        list.lines().find_map(|line| serde_json::from_str::<serde_json::Value>(line).ok()?.get("deviceList").cloned());
    value.and_then(|v| v.as_array().map(|devices| !devices.is_empty())).unwrap_or(false)
}

struct Worker {
    program: PathBuf,
    folder: PathBuf,
    bundle_id: String,
    quitting: Arc<AtomicBool>,
}

impl Worker {
    fn run(&self) {
        let mut retry = FIRST_RETRY;
        while !self.is_quitting() {
            if !self.sees_device() {
                retry = FIRST_RETRY;
                self.pause(LOOK_EVERY);
                continue;
            }
            system::log("an iPhone is connected; starting WebDriverAgent");
            let started = Instant::now();
            self.connect();
            if self.is_quitting() {
                break;
            }
            retry = if started.elapsed() > HEALTHY { FIRST_RETRY } else { retry };
            system::log(&format!("WebDriverAgent ended; next try in {} s", retry.as_secs()));
            self.pause(retry);
            retry = (retry * 2).min(LONGEST_RETRY);
        }
    }

    /// Returns when WebDriverAgent has ended or the app quits.
    fn connect(&self) {
        let Some(mut tunnel) = self.spawn(&["tunnel", "start", "--userspace"]) else { return };
        self.pause(TUNNEL_LEAD);
        let id = &self.bundle_id;
        // USE_IP: without it WebDriverAgent, which has no password, listens on Wi-Fi too.
        let agent = self.spawn(&[
            "runwda",
            &format!("--bundleid={id}"),
            &format!("--testrunnerbundleid={id}"),
            "--xctestconfig=WebDriverAgentRunner.xctest",
            "--env",
            "USE_IP=127.0.0.1",
            "--log-output=NUL",
        ]);
        if let Some(mut agent) = agent {
            while !self.is_quitting() && matches!(agent.try_wait(), Ok(None)) && matches!(tunnel.try_wait(), Ok(None)) {
                thread::sleep(Duration::from_millis(200));
            }
            end(&mut agent);
            // The tunnel closes the test session on the iPhone; give it a moment.
            thread::sleep(Duration::from_millis(500));
        }
        end(&mut tunnel);
    }

    fn sees_device(&self) -> bool {
        let output = system::hidden(&self.program).arg("list").current_dir(&self.folder).stdin(Stdio::null()).output();
        output.is_ok_and(|o| has_device(&String::from_utf8_lossy(&o.stdout)))
    }

    /// Its messages contain the iPhone's serial number, so they are not kept.
    fn spawn(&self, args: &[&str]) -> Option<Child> {
        let spawned = system::hidden(&self.program)
            .args(args)
            .current_dir(&self.folder)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn();
        spawned.inspect_err(|err| system::log(&format!("go-ios could not be started: {err}"))).ok()
    }

    fn is_quitting(&self) -> bool {
        self.quitting.load(Ordering::SeqCst)
    }

    fn pause(&self, time: Duration) {
        let until = Instant::now() + time;
        while !self.is_quitting() && Instant::now() < until {
            thread::sleep(Duration::from_millis(100));
        }
    }
}

fn end(child: &mut Child) {
    let _ = child.kill();
    let _ = child.wait();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn takes_only_a_bundle_id() {
        assert_eq!(
            bundle_id(br#"{"bundleId":"com.example.Runner.xctrunner"}"#).as_deref(),
            Some("com.example.Runner.xctrunner")
        );
        for bad in [r#"{"bundleId":"--help.x"}"#, r#"{"bundleId":"a b.c"}"#, r#"{"bundleId":""}"#, r#"{}"#, "x"] {
            assert_eq!(bundle_id(bad.as_bytes()), None, "{bad}");
        }
    }

    #[test]
    fn reads_the_device_list() {
        assert!(has_device("{\"level\":\"WARN\"}\n{\"deviceList\":[\"0000\"]}\n"));
        assert!(!has_device("{\"deviceList\":[]}"));
        assert!(!has_device("error"));
    }
}
