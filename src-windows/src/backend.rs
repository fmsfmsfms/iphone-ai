//! The Node.js backend: `node.exe server\server.mjs` next to this program.
//!
//! Each start gets a new random token, which only this window knows. The backend
//! prints `LISTENING <port>`; its stdin stays open as long as this app runs, and it
//! shuts down when that closes (Windows has no SIGTERM).

use std::io::{BufRead, BufReader, Read};
use std::process::{Child, Stdio};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::thread;
use std::time::{Duration, Instant};

use tauri::{AppHandle, Url};

use crate::{show_error, show_page, show_splash, system, Paths};

const STARTUP_TIMEOUT: Duration = Duration::from_secs(30);
/// How long the backend may take to stop: it lets go of the iPhone first.
const STOP_GRACE: Duration = Duration::from_secs(6);

#[derive(Clone, Copy, PartialEq)]
enum Phase {
    Stopped,
    Starting,
    Running(u16),
    Quitting,
}

struct State {
    phase: Phase,
    child: Option<Child>,
}

pub struct Backend {
    app: AppHandle,
    paths: Arc<Paths>,
    state: Mutex<State>,
}

impl Backend {
    pub fn new(app: &AppHandle, paths: Arc<Paths>) -> Arc<Self> {
        Arc::new(Self { app: app.clone(), paths, state: Mutex::new(State { phase: Phase::Stopped, child: None }) })
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn is_backend_url(&self, url: &Url) -> bool {
        let Phase::Running(port) = self.lock().phase else { return false };
        url.scheme() == "http" && url.host_str() == Some("127.0.0.1") && url.port() == Some(port)
    }

    pub fn start(self: &Arc<Self>) {
        {
            let mut state = self.lock();
            if state.phase != Phase::Stopped {
                return;
            }
            state.phase = Phase::Starting;
        }
        let me = Arc::clone(self);
        thread::spawn(move || {
            let message = me.run();
            let mut state = me.lock();
            if state.phase == Phase::Quitting {
                return;
            }
            state.phase = Phase::Stopped;
            drop(state);
            system::log(&message);
            show_error(&me.app, &message, &me.paths.log_file());
        });
    }

    /// Runs the backend until it ends; returns why.
    fn run(self: &Arc<Self>) -> String {
        let Some(token) = system::random_token() else { return "Windows gave no random numbers.".into() };
        let mut command = system::hidden(&self.paths.app.join("node.exe"));
        // Settings of a developer's shell must not reach the installed app.
        for (key, _) in std::env::vars_os() {
            let name = key.to_string_lossy().to_uppercase();
            if name.starts_with("IPHONE_AI_") || name.starts_with("NODE_") {
                command.env_remove(&key);
            }
        }
        command
            .arg("--disable-warning=ExperimentalWarning")
            .arg(self.paths.app.join("server").join("server.mjs"))
            .current_dir(&self.paths.data)
            .env("IPHONE_AI_DESKTOP_TOKEN", &token)
            .env("IPHONE_AI_PORT", "0")
            .env("IPHONE_AI_DATA_DIR", &self.paths.data)
            .env("IPHONE_AI_WEB_DIST", self.paths.app.join("web"))
            .env("IPHONE_AI_EXIT_WITH_STDIN", "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let claude = self.paths.app.join("claude-code").join("claude.exe");
        if claude.is_file() {
            command.env("IPHONE_AI_CLAUDE_CODE_BIN", claude);
        }
        let mut child = match command.spawn() {
            Ok(child) => child,
            Err(err) => return format!("The backend could not be started: {err}"),
        };
        system::log(&format!("backend started (process {})", child.id()));
        let (stdout, stderr) = (child.stdout.take(), child.stderr.take());
        {
            let mut state = self.lock();
            if state.phase == Phase::Quitting {
                drop(state);
                stop(child);
                return String::new();
            }
            state.child = Some(child);
        }
        if let Some(stderr) = stderr {
            // The backend's own log has the structured lines; keep the rest.
            thread::spawn(move || {
                each_line(stderr, |line| {
                    if !line.starts_with('{') {
                        system::log(line)
                    }
                })
            });
        }
        if let Some(stdout) = stdout {
            let me = Arc::clone(self);
            thread::spawn(move || {
                each_line(stdout, |line| match parse_listening(line) {
                    Some(port) => me.on_listening(port, &token),
                    None if !line.starts_with('{') => system::log(line),
                    None => {}
                })
            });
        }
        self.wait()
    }

    fn on_listening(&self, port: u16, token: &str) {
        {
            let mut state = self.lock();
            if state.phase != Phase::Starting {
                return;
            }
            state.phase = Phase::Running(port);
        }
        system::log(&format!("backend listens on 127.0.0.1:{port}"));
        show_page(&self.app, &format!("http://127.0.0.1:{port}/auth/desktop?token={token}"));
    }

    fn wait(&self) -> String {
        let started = Instant::now();
        loop {
            thread::sleep(Duration::from_millis(200));
            let mut state = self.lock();
            let starting = state.phase == Phase::Starting;
            let Some(child) = state.child.as_mut() else { return String::new() }; // quitting
            if let Ok(Some(status)) = child.try_wait() {
                state.child = None;
                return format!("The backend ended unexpectedly ({status}).");
            }
            if starting && started.elapsed() > STARTUP_TIMEOUT {
                let child = state.child.take();
                drop(state);
                if let Some(child) = child {
                    stop(child);
                }
                return format!("The backend was not ready within {} seconds.", STARTUP_TIMEOUT.as_secs());
            }
        }
    }

    pub fn handle_action(self: &Arc<Self>, action: &str) {
        match action {
            "retry" => {
                show_splash(&self.app);
                self.start();
            }
            "reveal-log" => system::show_in_explorer(&self.paths.log_file()),
            "quit" => self.app.exit(0),
            _ => {}
        }
    }

    pub fn shutdown(&self) {
        let child = {
            let mut state = self.lock();
            state.phase = Phase::Quitting;
            state.child.take()
        };
        if let Some(child) = child {
            stop(child);
        }
    }
}

/// Closes its stdin and waits; ends it by force if that takes too long.
fn stop(mut child: Child) {
    drop(child.stdin.take());
    let deadline = Instant::now() + STOP_GRACE;
    while Instant::now() < deadline {
        if !matches!(child.try_wait(), Ok(None)) {
            system::log("backend stopped");
            return;
        }
        thread::sleep(Duration::from_millis(50));
    }
    system::log("backend did not stop in time and was ended");
    let _ = child.kill();
}

pub fn each_line(stream: impl Read, mut on_line: impl FnMut(&str)) {
    let mut reader = BufReader::new(stream);
    let mut line = Vec::new();
    while matches!((&mut reader).take(64 * 1024).read_until(b'\n', &mut line), Ok(n) if n > 0) {
        let text = String::from_utf8_lossy(&line);
        let text = text.trim_end();
        if !text.is_empty() {
            on_line(text);
        }
        line.clear();
    }
}

fn parse_listening(line: &str) -> Option<u16> {
    line.strip_prefix("LISTENING ")?.trim().parse().ok().filter(|port| *port != 0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_port() {
        assert_eq!(parse_listening("LISTENING 47823"), Some(47823));
        assert_eq!(parse_listening("LISTENING 0"), None);
        assert_eq!(parse_listening("listening"), None);
    }

    #[test]
    fn splits_output_into_lines() {
        let mut lines = Vec::new();
        each_line("a\r\n\nb\u{fc}\nlast".as_bytes(), |line| lines.push(line.to_owned()));
        assert_eq!(lines, ["a", "b\u{fc}", "last"]);
    }
}
