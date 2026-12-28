//! iPhone AI for Windows (Tauri 2, WebView2). The macOS app is src-tauri; the two
//! share nothing but the backend and the UI.
//!
//! It shows a splash page, starts the bundled Node.js backend (backend.rs) and the
//! connection to the iPhone (phone.rs), points its window at the backend once that
//! reports `LISTENING <port>`, and stops everything when the window closes. The page
//! gets no IPC; only the splash page and the backend may load in the window.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(not(windows))]
compile_error!("This is the Windows app; the macOS app is src-tauri.");

mod backend;
mod phone;
mod system;

use std::path::{Path, PathBuf};
use std::sync::Arc;

use tauri::webview::{DownloadEvent, NewWindowResponse};
use tauri::window::Color;
use tauri::{
    AppHandle, Manager, PhysicalPosition, PhysicalSize, RunEvent, Theme, Url, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
};

use backend::Backend;
use phone::PhoneConnection;

const MAIN_WINDOW: &str = "main";
const TITLE: &str = "iPhone AI";
const MIN_SIZE: (f64, f64) = (1100.0, 720.0);
/// Matches the splash page, so the window never flashes white.
const BACKGROUND: Color = Color(11, 12, 16, 255);
/// Links on the error page: `/__shell/<action>`.
const ACTION_PREFIX: &str = "/__shell/";

/// Where the installed files and the user's data are.
pub struct Paths {
    /// The folder of `iPhone AI.exe`: node.exe, server/, web/, claude-code/, go-ios/.
    pub app: PathBuf,
    /// `%LOCALAPPDATA%\iPhone AI`, as in packages/server/src/core/paths.ts.
    pub data: PathBuf,
}

impl Paths {
    fn resolve() -> Option<Self> {
        let app = std::env::current_exe().ok()?.parent()?.to_path_buf();
        let data = match std::env::var_os("IPHONE_AI_DATA_DIR") {
            Some(dir) => PathBuf::from(dir),
            None => PathBuf::from(std::env::var_os("LOCALAPPDATA")?).join("iPhone AI"),
        };
        Some(Self { app, data })
    }

    pub fn log_file(&self) -> PathBuf {
        self.data.join("logs").join("windows-app.log")
    }

    fn window_file(&self) -> PathBuf {
        self.data.join("window.json")
    }
}

fn main() {
    let Some(paths) = Paths::resolve().map(Arc::new) else { return };
    // One backend per data folder: a second start only shows the first one's window.
    let Some(_instance) = system::claim_single_instance(&paths.data, TITLE) else { return };
    let _ = std::fs::create_dir_all(paths.data.join("logs"));
    system::start_log(&paths.log_file());
    system::log("iPhone AI starts");
    // Whatever happens to this process, nothing it started stays behind.
    system::end_children_with_this_process();

    let app = tauri::Builder::default()
        .setup(move |app| {
            let handle = app.handle().clone();
            let backend = Backend::new(&handle, Arc::clone(&paths));
            app.manage(Arc::clone(&backend));
            app.manage(PhoneConnection::start(Arc::clone(&paths)));
            create_window(&handle, &backend, &paths)?;
            backend.start();
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("failed to initialise iPhone AI");

    app.run(|app, event| {
        if let RunEvent::Exit = event {
            app.state::<Arc<Backend>>().shutdown();
            app.state::<PhoneConnection>().shutdown();
            system::log("iPhone AI ended");
        }
    });
}

fn create_window(app: &AppHandle, backend: &Arc<Backend>, paths: &Arc<Paths>) -> tauri::Result<WebviewWindow> {
    let nav = Arc::clone(backend);
    let popup = Arc::clone(backend);
    let downloads = Arc::clone(backend);
    let window = WebviewWindowBuilder::new(app, MAIN_WINDOW, WebviewUrl::App("index.html".into()))
        .title(TITLE)
        .inner_size(1440.0, 900.0)
        .min_inner_size(MIN_SIZE.0, MIN_SIZE.1)
        .center()
        .theme(Some(Theme::Dark))
        .background_color(BACKGROUND)
        .visible(false)
        .data_directory(paths.data.join("webview"))
        // Let the page receive files dropped on it (importing a workflow).
        .disable_drag_drop_handler()
        .on_navigation(move |url| allow_navigation(&nav, url))
        .on_new_window(move |url, _| {
            if !popup.is_backend_url(&url) && !is_local_page(&url) {
                system::open_in_browser(&url);
            }
            NewWindowResponse::Deny
        })
        .on_download(move |_, event| match event {
            DownloadEvent::Requested { url, .. } => {
                downloads.is_backend_url(&url) || matches!(url.scheme(), "blob" | "data")
            }
            _ => true,
        })
        .build()?;

    restore_place(&window, &paths.window_file());
    let (place, file) = (window.clone(), paths.window_file());
    window.on_window_event(move |event| {
        if let WindowEvent::CloseRequested { .. } = event {
            save_place(&place, &file);
        }
    });
    window.show()?;
    window.set_focus()?;
    Ok(window)
}

/// Only the splash page and the running backend may load in the window.
fn allow_navigation(backend: &Arc<Backend>, url: &Url) -> bool {
    if is_local_page(url) {
        if let Some(action) = url.path().strip_prefix(ACTION_PREFIX) {
            backend.handle_action(action);
            return false;
        }
        return true;
    }
    if backend.is_backend_url(url) || url.scheme() == "about" {
        return true;
    }
    system::open_in_browser(url);
    false
}

/// The embedded pages (`frontendDist`) as WebView2 sees them.
fn is_local_page(url: &Url) -> bool {
    url.host_str() == Some("tauri.localhost")
}

/// The window opens where it was closed, unless that screen is gone.
fn restore_place(window: &WebviewWindow, file: &Path) {
    let Some(place) = std::fs::read(file).ok().and_then(|data| parse_place(&data)) else { return };
    let monitors = window.available_monitors().unwrap_or_default();
    let is_visible = monitors.iter().any(|m| {
        let (at, size) = (m.position(), m.size());
        on_screen(place, (at.x, at.y), (size.width as i32, size.height as i32))
    });
    if !is_visible {
        return;
    }
    let (x, y, width, height, maximized) = place;
    let _ = window.set_position(PhysicalPosition::new(x, y));
    let _ = window.set_size(PhysicalSize::new(width, height));
    if maximized {
        let _ = window.maximize();
    }
}

type Place = (i32, i32, u32, u32, bool);

fn parse_place(data: &[u8]) -> Option<Place> {
    let value: serde_json::Value = serde_json::from_slice(data).ok()?;
    let number = |key: &str| value.get(key)?.as_i64().and_then(|n| i32::try_from(n).ok());
    let size = |key: &str| number(key).filter(|n| (200..20_000).contains(n)).map(|n| n as u32);
    Some((number("x")?, number("y")?, size("width")?, size("height")?, value.get("maximized")?.as_bool()?))
}

/// The middle of the title bar is on this screen, so that the window can be moved.
fn on_screen((x, y, width, ..): Place, at: (i32, i32), size: (i32, i32)) -> bool {
    let middle = x + width as i32 / 2;
    middle >= at.0 && middle < at.0 + size.0 && y >= at.1 && y < at.1 + size.1 - 50
}

fn save_place(window: &WebviewWindow, file: &Path) {
    if window.is_minimized().unwrap_or(true) {
        return;
    }
    let (Ok(at), Ok(size), Ok(maximized)) = (window.outer_position(), window.inner_size(), window.is_maximized())
    else {
        return;
    };
    let place =
        serde_json::json!({ "x": at.x, "y": at.y, "width": size.width, "height": size.height, "maximized": maximized });
    let _ = std::fs::write(file, place.to_string());
}

pub fn show_page(app: &AppHandle, url: &str) {
    if let (Some(window), Ok(url)) = (app.get_webview_window(MAIN_WINDOW), Url::parse(url)) {
        if let Err(err) = window.navigate(url) {
            system::log(&format!("could not open a page: {err}"));
        }
    }
}

pub fn show_splash(app: &AppHandle) {
    show_page(app, "http://tauri.localhost/index.html#starting");
}

pub fn show_error(app: &AppHandle, message: &str, log_file: &Path) {
    show_page(app, &error_url(message, log_file));
}

fn error_url(message: &str, log_file: &Path) -> String {
    let payload = serde_json::json!({ "message": message, "log": log_file.display().to_string() }).to_string();
    let encoded: String = payload
        .bytes()
        .map(|b| if b.is_ascii_alphanumeric() { char::from(b).to_string() } else { format!("%{b:02X}") })
        .collect();
    format!("http://tauri.localhost/index.html#error={encoded}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_error_page_gets_its_text_in_the_fragment() {
        let url = Url::parse(&error_url("It's \"broken\" & ü #1", Path::new("C:\\a b\\x.log"))).unwrap();
        assert!(is_local_page(&url));
        assert_eq!(url.path(), "/index.html");
        assert!(url.fragment().unwrap().starts_with("error=%7B%22"));
        assert!(!is_local_page(&Url::parse("https://example.com/").unwrap()));
    }

    #[test]
    fn a_window_is_restored_only_onto_a_screen_that_is_there() {
        let place = parse_place(br#"{"x":2570,"y":-400,"width":1690,"height":940,"maximized":false}"#).unwrap();
        assert!(on_screen(place, (2560, -477), (1707, 1920)));
        assert!(!on_screen(place, (0, 0), (2560, 1440)));
        assert!(parse_place(br#"{"x":0,"y":0,"width":5,"height":940,"maximized":false}"#).is_none());
        assert!(parse_place(b"nonsense").is_none());
    }
}
