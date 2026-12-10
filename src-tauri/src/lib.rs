use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::Read,
    path::PathBuf,
    process::Stdio,
    sync::{
        atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering},
        Arc,
    },
};
use tauri::{AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, PhysicalSize, State};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, Command},
    sync::{oneshot, Mutex, RwLock},
    time::{timeout, Duration},
};

static APP_LANGUAGE_ENGLISH: AtomicBool = AtomicBool::new(false);

fn localized_text(zh: &'static str, en: &'static str) -> &'static str {
    if APP_LANGUAGE_ENGLISH.load(Ordering::SeqCst) {
        en
    } else {
        zh
    }
}

struct AppState {
    runtime: Mutex<Option<Arc<CodexRuntime>>>,
    cold_wake_pending: AtomicBool,
    background_start: bool,
    wake_enabled: AtomicBool,
    wake_ready: AtomicBool,
    wake_supervisor_running: AtomicBool,
    wake_pid: AtomicU32,
    wake_authorization: RwLock<String>,
    compact_scene: AtomicBool,
    tray_menu_items: std::sync::Mutex<Option<TrayMenuItems>>,
}

#[derive(Clone)]
struct TrayMenuItems {
    show: tauri::menu::MenuItem<tauri::Wry>,
    wake: tauri::menu::MenuItem<tauri::Wry>,
    stop: tauri::menu::MenuItem<tauri::Wry>,
    compact: tauri::menu::MenuItem<tauri::Wry>,
    settings: tauri::menu::MenuItem<tauri::Wry>,
    quit: tauri::menu::MenuItem<tauri::Wry>,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
enum AppLanguage {
    Zh,
    En,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "lowercase")]
enum SceneMode {
    Full,
    Compact,
}

fn should_raise_second_instance(arguments: &[String]) -> bool {
    arguments.iter().any(|argument| argument == "--jarvis-wake")
        || !arguments.iter().any(|argument| argument == "--background")
}

#[cfg(test)]
mod scene_geometry_tests {
    use super::*;

    #[test]
    fn resizing_preserves_the_window_center() {
        let centered = centered_scene_position(
            tauri::PhysicalPosition::new(100, 200),
            tauri::PhysicalSize::new(1100, 760),
            tauri::PhysicalSize::new(550, 380),
        );
        assert_eq!(centered, tauri::PhysicalPosition::new(375, 390));
    }

    #[test]
    fn interactive_second_launches_raise_the_existing_window() {
        assert!(should_raise_second_instance(&["jarvis-codex".to_owned()]));
        assert!(should_raise_second_instance(&[
            "jarvis-codex".to_owned(),
            "--jarvis-wake".to_owned(),
        ]));
    }

    #[test]
    fn duplicate_background_launch_stays_hidden() {
        assert!(!should_raise_second_instance(&[
            "jarvis-codex".to_owned(),
            "--background".to_owned(),
        ]));
    }
}

#[cfg(test)]
mod server_request_tests {
    use super::*;

    #[test]
    fn approvals_use_each_method_reply_shape() {
        let none = Value::Null;
        assert_eq!(
            server_request_response("item/commandExecution/requestApproval", &none, true),
            Some(json!({"decision": "accept"}))
        );
        assert_eq!(
            server_request_response("execCommandApproval", &none, false),
            Some(json!({"decision": "denied"}))
        );
        let permissions = json!({"permissions": {"network": {"enabled": true}}});
        assert_eq!(
            server_request_response("item/permissions/requestApproval", &permissions, true),
            Some(json!({"permissions": {"network": {"enabled": true}}, "scope": "turn"}))
        );
        assert_eq!(
            server_request_response("item/permissions/requestApproval", &permissions, false),
            Some(json!({"permissions": {}}))
        );
    }

    #[test]
    fn computer_use_elicitations_accept_with_form_content() {
        let form = json!({
            "mode": "form",
            "message": "Allow Codex to use Music?",
            "requestedSchema": {"type": "object", "properties": {
                "allow": {"type": "boolean"},
                "scope": {"type": "string", "default": "session"},
                "note": {"type": "string"}
            }}
        });
        assert_eq!(
            server_request_response("mcpServer/elicitation/request", &form, true),
            Some(json!({"action": "accept", "content": {"allow": true, "scope": "session"}}))
        );
        assert_eq!(
            server_request_response("mcpServer/elicitation/request", &form, false),
            Some(json!({"action": "decline"}))
        );
        let url = json!({"mode": "url", "url": "https://example.com", "elicitationId": "e", "message": "m"});
        assert_eq!(
            server_request_response("mcpServer/elicitation/request", &url, true),
            Some(json!({"action": "accept"}))
        );
    }

    #[test]
    fn non_approval_requests_are_not_presented() {
        for method in [
            "item/tool/requestUserInput",
            "item/tool/call",
            "attestation/generate",
        ] {
            assert_eq!(server_request_response(method, &Value::Null, true), None);
        }
    }
}

struct TrayMenuCopy {
    show: &'static str,
    wake: &'static str,
    stop: &'static str,
    compact: &'static str,
    expand: &'static str,
    settings: &'static str,
    quit: &'static str,
}

fn tray_menu_copy(language: AppLanguage) -> TrayMenuCopy {
    match language {
        AppLanguage::Zh => TrayMenuCopy {
            show: "打开 Jarvis",
            wake: "开始语音对话",
            stop: "停止当前任务",
            compact: "紧凑场景",
            expand: "恢复完整场景",
            settings: "设置…",
            quit: "退出 Jarvis",
        },
        AppLanguage::En => TrayMenuCopy {
            show: "Open Jarvis",
            wake: "Start voice conversation",
            stop: "Stop current task",
            compact: "Compact scene",
            expand: "Restore full scene",
            settings: "Settings…",
            quit: "Quit Jarvis",
        },
    }
}

#[tauri::command]
fn set_app_language(language: AppLanguage, state: State<'_, AppState>) -> Result<(), String> {
    APP_LANGUAGE_ENGLISH.store(matches!(language, AppLanguage::En), Ordering::SeqCst);
    let copy = tray_menu_copy(language);
    let items = state.tray_menu_items.lock().map_err(|_| {
        localized_text(
            "无法更新状态栏语言",
            "Unable to update the status-bar language",
        )
        .to_owned()
    })?;
    let Some(items) = items.as_ref() else {
        return Ok(());
    };
    items
        .show
        .set_text(copy.show)
        .map_err(|error| error.to_string())?;
    items
        .wake
        .set_text(copy.wake)
        .map_err(|error| error.to_string())?;
    items
        .stop
        .set_text(copy.stop)
        .map_err(|error| error.to_string())?;
    items
        .compact
        .set_text(if state.compact_scene.load(Ordering::SeqCst) {
            copy.expand
        } else {
            copy.compact
        })
        .map_err(|error| error.to_string())?;
    items
        .settings
        .set_text(copy.settings)
        .map_err(|error| error.to_string())?;
    items
        .quit
        .set_text(copy.quit)
        .map_err(|error| error.to_string())?;
    Ok(())
}

#[tauri::command]
fn startup_is_background(state: State<'_, AppState>) -> bool {
    state.background_start
}

#[tauri::command]
fn current_scene_mode(state: State<'_, AppState>) -> SceneMode {
    if state.compact_scene.load(Ordering::SeqCst) {
        SceneMode::Compact
    } else {
        SceneMode::Full
    }
}

#[cfg(target_os = "macos")]
#[tauri::command]
async fn request_microphone_permission() -> Result<String, String> {
    use block2::RcBlock;
    use objc2::runtime::Bool;
    use objc2_av_foundation::{AVAuthorizationStatus, AVCaptureDevice, AVMediaTypeAudio};
    use std::sync::Mutex as StdMutex;

    let media_type = unsafe { AVMediaTypeAudio }.ok_or_else(|| {
        localized_text(
            "macOS 未提供音频授权类型",
            "macOS did not provide the audio authorization media type",
        )
        .to_owned()
    })?;
    let status = unsafe { AVCaptureDevice::authorizationStatusForMediaType(media_type) };
    match status {
        AVAuthorizationStatus::Authorized => return Ok("authorized".to_owned()),
        AVAuthorizationStatus::Denied => return Ok("denied".to_owned()),
        AVAuthorizationStatus::Restricted => return Ok("restricted".to_owned()),
        _ => {}
    }

    let (sender, receiver) = oneshot::channel::<bool>();
    let sender = Arc::new(StdMutex::new(Some(sender)));
    {
        let completion_sender = sender.clone();
        let completion = RcBlock::new(move |granted: Bool| {
            if let Ok(mut guard) = completion_sender.lock() {
                if let Some(sender) = guard.take() {
                    let _ = sender.send(granted.as_bool());
                }
            }
        });
        unsafe {
            AVCaptureDevice::requestAccessForMediaType_completionHandler(media_type, &completion);
        }
    }
    let granted = receiver.await.map_err(|_| {
        localized_text(
            "macOS 麦克风授权回调中断",
            "The macOS microphone authorization callback was interrupted",
        )
        .to_owned()
    })?;
    Ok(if granted { "authorized" } else { "denied" }.to_owned())
}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
async fn request_microphone_permission() -> Result<String, String> {
    Ok("authorized".to_owned())
}

struct CodexRuntime {
    writer: Mutex<ChildStdin>,
    child: Mutex<Child>,
    pending: Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>,
    /// Pending server-initiated requests keyed by RPC id, holding the method
    /// and params needed to build the protocol-specific reply.
    server_requests: Mutex<HashMap<String, (String, Value)>>,
    next_id: AtomicU64,
    thread_id: RwLock<Option<String>>,
    active_turn: RwLock<Option<String>>,
    voice_active: AtomicBool,
    voice_phase: RwLock<String>,
    realtime_session_id: RwLock<Option<String>>,
    permission_mode: PermissionMode,
    workspace: String,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
enum PermissionMode {
    Safe,
    Auto,
    Full,
}

struct PermissionProfile {
    approval_policy: &'static str,
    sandbox: &'static str,
    instructions: &'static str,
}

impl PermissionMode {
    fn profile(self) -> PermissionProfile {
        match self {
            Self::Safe => PermissionProfile {
                approval_policy: "on-request",
                sandbox: "workspace-write",
                instructions: "Require explicit confirmation when Codex requests approval for actions outside the workspace boundary or for risky operations.",
            },
            Self::Auto => PermissionProfile {
                approval_policy: "never",
                sandbox: "workspace-write",
                instructions: "Work autonomously inside the selected workspace. Never request elevated access; if an action is blocked by the sandbox, explain the blocked boundary and continue with the safest in-workspace alternative.",
            },
            Self::Full => PermissionProfile {
                approval_policy: "never",
                sandbox: "danger-full-access",
                instructions: "Full filesystem and network access is enabled. Still avoid destructive or irreversible actions unless the user explicitly requested the exact action and target.",
            },
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SessionInfo {
    thread_id: String,
    cwd: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DirectVoiceInfo {
    codex_connected: bool,
    voice_active: bool,
    phase: String,
    protocol: &'static str,
    thread_id: Option<String>,
    realtime_session_id: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct VoiceCatalog {
    voices: Vec<String>,
    default_voice: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct WakeStatus {
    enabled: bool,
    ready: bool,
    authorization: String,
}

fn raise_jarvis_window(app: &AppHandle) {
    let app_handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        #[cfg(target_os = "macos")]
        {
            use objc2::MainThreadMarker;
            use objc2_app_kit::NSApplication;

            if let Some(mtm) = MainThreadMarker::new() {
                let application = NSApplication::sharedApplication(mtm);
                #[allow(deprecated)]
                application.activateIgnoringOtherApps(true);
            }
        }

        if let Some(window) = app_handle.get_webview_window("main") {
            let _ = window.show();
            let _ = window.unminimize();
            // A short floating interval lets macOS finish switching the
            // active application before the window returns to normal level.
            let _ = window.set_always_on_top(true);
            let _ = window.set_focus();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(Duration::from_millis(700)).await;
                let _ = window.set_always_on_top(false);
            });
        }
    });
}

fn raise_jarvis_window_after_menu(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        // Status-menu tracking still owns focus while the callback runs.
        // Wait for it to close before using the same activation path as ⌘J.
        tokio::time::sleep(Duration::from_millis(80)).await;
        raise_jarvis_window(&app);
    });
}

fn raise_jarvis_window_after_wake(app: &AppHandle) {
    raise_jarvis_window(app);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        // Cold startup and WebRTC microphone acquisition can briefly take
        // activation back. Repeat the shortcut path after they have settled.
        tokio::time::sleep(Duration::from_millis(450)).await;
        raise_jarvis_window(&app);
    });
}

fn centered_scene_position(
    position: PhysicalPosition<i32>,
    current_size: PhysicalSize<u32>,
    target_size: PhysicalSize<u32>,
) -> PhysicalPosition<i32> {
    PhysicalPosition::new(
        position.x + (current_size.width as i32 - target_size.width as i32) / 2,
        position.y + (current_size.height as i32 - target_size.height as i32) / 2,
    )
}

#[cfg(target_os = "macos")]
std::thread_local! {
    static SCENE_SNAPSHOT_OVERLAY: std::cell::RefCell<Option<objc2::rc::Retained<objc2_app_kit::NSWindow>>> =
        const { std::cell::RefCell::new(None) };
}

#[cfg(target_os = "macos")]
const SCENE_LIVE_SURFACE_PRIME_ALPHA: f64 = 0.01;

#[cfg(target_os = "macos")]
const SCENE_LIVE_SURFACE_HANDOFF_DELAY_MS: u64 = 50;

#[cfg(target_os = "macos")]
fn set_scene_window_frame(
    window: &tauri::WebviewWindow,
    target_size: LogicalSize<f64>,
) -> Result<(), String> {
    use objc2_app_kit::NSWindow;

    let native_window = window.ns_window().map_err(|error| error.to_string())?;
    let native_window: &NSWindow = unsafe { &*native_window.cast() };
    let mut frame = native_window.frame();
    frame.origin.x += (frame.size.width - target_size.width) / 2.0;
    frame.origin.y += (frame.size.height - target_size.height) / 2.0;
    frame.size.width = target_size.width;
    frame.size.height = target_size.height;
    // One atomic frame mutation also prevents a transient top-left anchor.
    native_window.setFrame_display(frame, true);
    Ok(())
}

#[cfg(target_os = "macos")]
async fn set_scene_webview_alpha(window: &tauri::WebviewWindow, alpha: f64) -> Result<(), String> {
    use objc2_web_kit::WKWebView;

    let (alpha_tx, alpha_rx) = oneshot::channel::<()>();
    window
        .with_webview(move |platform_webview| {
            let webview: &WKWebView = unsafe { &*platform_webview.inner().cast() };
            webview.setAlphaValue(alpha);
            let _ = alpha_tx.send(());
        })
        .map_err(|error| error.to_string())?;
    alpha_rx
        .await
        .map_err(|_| "The WebView alpha update was interrupted".to_owned())
}

#[cfg(target_os = "macos")]
fn scene_snapshot_overlay_visible() -> bool {
    SCENE_SNAPSHOT_OVERLAY.with(|overlay| overlay.borrow().is_some())
}

#[cfg(target_os = "macos")]
fn hide_scene_snapshot_overlay() {
    SCENE_SNAPSHOT_OVERLAY.with(|overlay| {
        if let Some(window) = overlay.borrow_mut().take() {
            window.orderOut(None);
        }
    });
}

#[cfg(target_os = "macos")]
fn show_scene_snapshot_overlay(
    window: &tauri::WebviewWindow,
    image: &objc2_app_kit::NSImage,
) -> Result<(), String> {
    use objc2::{MainThreadMarker, MainThreadOnly};
    use objc2_app_kit::{
        NSBackingStoreType, NSColor, NSImageView, NSWindow, NSWindowOrderingMode, NSWindowStyleMask,
    };

    let mtm = MainThreadMarker::new()
        .ok_or_else(|| "The scene snapshot must be installed on the main thread".to_owned())?;
    let native_window = window.ns_window().map_err(|error| error.to_string())?;
    let native_window: &NSWindow = unsafe { &*native_window.cast() };
    let frame = native_window.frame();
    let overlay = unsafe {
        NSWindow::initWithContentRect_styleMask_backing_defer(
            NSWindow::alloc(mtm),
            frame,
            NSWindowStyleMask::Borderless,
            NSBackingStoreType::Buffered,
            false,
        )
    };
    unsafe { overlay.setReleasedWhenClosed(false) };
    overlay.setOpaque(false);
    overlay.setBackgroundColor(Some(&NSColor::clearColor()));
    overlay.setHasShadow(false);
    overlay.setIgnoresMouseEvents(true);
    overlay.setLevel(native_window.level());

    let image_view = NSImageView::imageViewWithImage(image, mtm);
    let mut image_frame = frame;
    image_frame.origin.x = 0.0;
    image_frame.origin.y = 0.0;
    image_view.setFrame(image_frame);
    overlay.setContentView(Some(&image_view));
    overlay.display();

    hide_scene_snapshot_overlay();
    overlay.orderWindow_relativeTo(NSWindowOrderingMode::Above, native_window.windowNumber());
    SCENE_SNAPSHOT_OVERLAY.with(|snapshot| *snapshot.borrow_mut() = Some(overlay));
    Ok(())
}

fn resize_scene_window(app: &AppHandle, mode: SceneMode) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let compact = matches!(mode, SceneMode::Compact);
    let target_size = if compact {
        LogicalSize::new(550.0, 380.0)
    } else {
        LogicalSize::new(1100.0, 760.0)
    };
    let centered_position = window
        .outer_position()
        .ok()
        .zip(window.outer_size().ok())
        .zip(window.scale_factor().ok())
        .map(|((position, current_size), scale_factor)| {
            centered_scene_position(
                position,
                current_size,
                target_size.to_physical(scale_factor),
            )
        });

    if compact {
        let _ = window.set_min_size(Some(LogicalSize::new(360.0, 240.0)));
    }

    #[cfg(target_os = "macos")]
    let atomically_resized = set_scene_window_frame(&window, target_size).is_ok();
    #[cfg(not(target_os = "macos"))]
    let atomically_resized = false;

    if !atomically_resized {
        let _ = window.set_size(target_size);
        if let Some(centered_position) = centered_position {
            let _ = window.set_position(centered_position);
        }
    }
    if !compact {
        let _ = window.set_min_size(Some(LogicalSize::new(900.0, 600.0)));
    }
}

fn set_scene_mode(app: &AppHandle, mode: SceneMode) {
    let compact = matches!(mode, SceneMode::Compact);
    let state = app.state::<AppState>();
    state.compact_scene.store(compact, Ordering::SeqCst);
    if let Ok(items) = state.tray_menu_items.lock() {
        if let Some(items) = items.as_ref() {
            let _ = items.compact.set_text(if compact {
                localized_text("恢复完整场景", "Restore full scene")
            } else {
                localized_text("紧凑场景", "Compact scene")
            });
        }
    }

    let app_handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let _ = app_handle.emit("jarvis-scene-mode", mode);
    });
}

fn toggle_scene_mode(app: &AppHandle) -> SceneMode {
    let compact = app.state::<AppState>().compact_scene.load(Ordering::SeqCst);
    let mode = if compact {
        SceneMode::Full
    } else {
        SceneMode::Compact
    };
    set_scene_mode(app, mode);
    mode
}

#[tauri::command]
fn toggle_compact_scene(app: AppHandle) -> SceneMode {
    toggle_scene_mode(&app)
}

#[tauri::command]
async fn prepare_scene_window_resize(app: AppHandle) -> Result<SceneMode, String> {
    let mode = if app.state::<AppState>().compact_scene.load(Ordering::SeqCst) {
        SceneMode::Compact
    } else {
        SceneMode::Full
    };

    #[cfg(target_os = "macos")]
    {
        use block2::RcBlock;
        use objc2::MainThreadMarker;
        use objc2_app_kit::NSImage;
        use objc2_web_kit::{WKSnapshotConfiguration, WKWebView};
        use std::sync::Mutex as StdMutex;

        let window = app
            .get_webview_window("main")
            .ok_or_else(|| "The main scene window is unavailable".to_owned())?;
        let snapshot_window = window.clone();
        let (prepared_tx, prepared_rx) = oneshot::channel::<Result<(), String>>();
        window
            .with_webview(move |platform_webview| {
                let mtm = MainThreadMarker::new()
                    .expect("with_webview must run on the macOS main thread");
                let webview: &WKWebView = unsafe { &*platform_webview.inner().cast() };
                // SAFETY: WKSnapshotConfiguration has no additional init preconditions.
                let configuration = unsafe { WKSnapshotConfiguration::new(mtm) };
                let prepared_tx = StdMutex::new(Some(prepared_tx));
                let completion = RcBlock::new(move |image: *mut NSImage, _error| {
                    let result = unsafe { image.as_ref() }
                        .ok_or_else(|| "WebKit did not return a scene snapshot".to_owned())
                        .and_then(|image| show_scene_snapshot_overlay(&snapshot_window, image));
                    if let Ok(mut sender) = prepared_tx.lock() {
                        if let Some(sender) = sender.take() {
                            let _ = sender.send(result);
                        }
                    }
                });
                unsafe {
                    webview.takeSnapshotWithConfiguration_completionHandler(
                        Some(&configuration),
                        &completion,
                    );
                }
            })
            .map_err(|error| error.to_string())?;
        prepared_rx
            .await
            .map_err(|_| "The scene snapshot callback was interrupted".to_owned())??;
        // Conceal only the composited WebView. Keeping its NSWindow visible
        // allows requestAnimationFrame and the target layout to keep advancing
        // behind the independent snapshot overlay.
        if let Err(error) = set_scene_webview_alpha(&window, 0.0).await {
            let _ = app.run_on_main_thread(hide_scene_snapshot_overlay);
            return Err(error);
        }
    }

    Ok(mode)
}

#[tauri::command]
async fn settle_scene_window(app: AppHandle) -> Result<SceneMode, String> {
    let state = app.state::<AppState>();
    let mode = if state.compact_scene.load(Ordering::SeqCst) {
        SceneMode::Compact
    } else {
        SceneMode::Full
    };

    let app_handle = app.clone();
    let (settled_tx, settled_rx) = oneshot::channel::<Result<(), String>>();
    app.run_on_main_thread(move || {
        #[cfg(target_os = "macos")]
        if !scene_snapshot_overlay_visible() {
            let _ = settled_tx.send(Err(
                "Scene resize was cancelled because its snapshot overlay is unavailable".to_owned(),
            ));
            return;
        }
        resize_scene_window(&app_handle, mode);
        let _ = settled_tx.send(Ok(()));
    })
    .map_err(|error| error.to_string())?;
    settled_rx.await.map_err(|error| error.to_string())??;
    Ok(mode)
}

#[tauri::command]
async fn finish_scene_window_resize(app: AppHandle) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        use block2::RcBlock;
        use objc2::{rc::Retained, MainThreadMarker};
        use objc2_app_kit::NSImage;
        use objc2_web_kit::{WKSnapshotConfiguration, WKWebView};
        use std::sync::Mutex as StdMutex;

        let Some(window) = app.get_webview_window("main") else {
            return Ok(());
        };
        let (finished_tx, finished_rx) = oneshot::channel::<Result<(), String>>();
        if let Err(error) = window.with_webview(move |platform_webview| {
            let mtm =
                MainThreadMarker::new().expect("with_webview must run on the macOS main thread");
            let webview: &WKWebView = unsafe { &*platform_webview.inner().cast() };
            let finished_tx = StdMutex::new(Some(finished_tx));
            let Some(finished_webview) =
                (unsafe { Retained::retain(webview as *const WKWebView as *mut WKWebView) })
            else {
                if let Ok(mut sender) = finished_tx.lock() {
                    if let Some(sender) = sender.take() {
                        let _ = sender.send(Err("The target WebView is unavailable".to_owned()));
                    }
                }
                return;
            };
            // An explicit target-viewport snapshot is a reliable WebKit render
            // barrier even when the independent source snapshot fully occludes
            // the resized WebView and requestAnimationFrame has been suspended.
            let configuration = unsafe { WKSnapshotConfiguration::new(mtm) };
            let primed_webview = finished_webview.clone();
            let completion = RcBlock::new(move |image: *mut NSImage, _error| {
                let result = if image.is_null() {
                    Err("WebKit did not render the target scene snapshot".to_owned())
                } else {
                    Ok(())
                };
                // A non-zero alpha makes WindowServer commit the target live
                // surface. Keep it visually negligible because transparent
                // pixels in the source snapshot cannot occlude a stale surface.
                primed_webview.setAlphaValue(SCENE_LIVE_SURFACE_PRIME_ALPHA);
                if let Ok(mut sender) = finished_tx.lock() {
                    if let Some(sender) = sender.take() {
                        let _ = sender.send(result);
                    }
                }
            });
            unsafe {
                finished_webview.takeSnapshotWithConfiguration_completionHandler(
                    Some(&configuration),
                    &completion,
                );
            }
        }) {
            let _ = set_scene_webview_alpha(&window, 1.0).await;
            let _ = app.run_on_main_thread(hide_scene_snapshot_overlay);
            return Err(error.to_string());
        }

        let target_result = match timeout(Duration::from_millis(1_200), finished_rx).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err("The target scene snapshot callback was interrupted".to_owned()),
            Err(_) => Err("The target scene snapshot timed out".to_owned()),
        };
        if let Err(error) = target_result {
            let _ = set_scene_webview_alpha(&window, 1.0).await;
            let _ = app.run_on_main_thread(hide_scene_snapshot_overlay);
            return Err(error);
        }

        // Keep the snapshot in front while the minimally visible WebView
        // commits its target IOSurface. Fifty milliseconds covers three 60 Hz
        // compositor frames; the 1% prime cannot visibly leak stale content
        // through the snapshot's transparent pixels.
        tokio::time::sleep(Duration::from_millis(SCENE_LIVE_SURFACE_HANDOFF_DELAY_MS)).await;
        set_scene_webview_alpha(&window, 1.0).await?;
        let (overlay_hidden_tx, overlay_hidden_rx) = oneshot::channel::<()>();
        app.run_on_main_thread(move || {
            hide_scene_snapshot_overlay();
            let _ = overlay_hidden_tx.send(());
        })
        .map_err(|error| error.to_string())?;
        overlay_hidden_rx
            .await
            .map_err(|_| "The scene snapshot handoff was interrupted".to_owned())?;
    }

    #[cfg(not(target_os = "macos"))]
    let _ = app;

    Ok(())
}

impl CodexRuntime {
    async fn spawn(
        app: AppHandle,
        permission_mode: PermissionMode,
        workspace: String,
    ) -> Result<Arc<Self>, String> {
        let codex_binary = codex_binary_path(&app)?;
        let mut child = Command::new(&codex_binary)
            // Realtime is an experimental app-server surface. Enable it only
            // for this isolated Jarvis child; never mutate ~/.codex/config.toml.
            .args(["app-server", "--enable", "realtime_conversation", "--stdio"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .map_err(|error| {
                format!(
                    "{}: {error}",
                    localized_text(
                        "无法启动 codex app-server",
                        "Could not start codex app-server"
                    )
                )
            })?;
        let writer = child.stdin.take().ok_or_else(|| {
            localized_text("无法连接 Codex stdin", "Could not connect to Codex stdin").to_owned()
        })?;
        let stdout = child.stdout.take().ok_or_else(|| {
            localized_text("无法连接 Codex stdout", "Could not connect to Codex stdout").to_owned()
        })?;
        let stderr = child.stderr.take().ok_or_else(|| {
            localized_text("无法连接 Codex stderr", "Could not connect to Codex stderr").to_owned()
        })?;
        let runtime = Arc::new(Self {
            writer: Mutex::new(writer),
            child: Mutex::new(child),
            pending: Mutex::new(HashMap::new()),
            server_requests: Mutex::new(HashMap::new()),
            next_id: AtomicU64::new(1),
            thread_id: RwLock::new(None),
            active_turn: RwLock::new(None),
            voice_active: AtomicBool::new(false),
            voice_phase: RwLock::new("standby".to_owned()),
            realtime_session_id: RwLock::new(None),
            permission_mode,
            workspace,
        });

        let weak = Arc::downgrade(&runtime);
        let event_app = app.clone();
        tauri::async_runtime::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let Ok(message) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
                #[cfg(debug_assertions)]
                eprintln!(
                    "codex rpc: id={} method={}",
                    message
                        .get("id")
                        .map(Value::to_string)
                        .unwrap_or_else(|| "-".to_owned()),
                    message.get("method").and_then(Value::as_str).unwrap_or("-")
                );
                if message.get("method").is_none() {
                    if let Some(id) = message.get("id").and_then(Value::as_u64) {
                        if let Some(runtime) = weak.upgrade() {
                            if let Some(sender) = runtime.pending.lock().await.remove(&id) {
                                let result = if let Some(error) = message.get("error") {
                                    Err(error
                                        .get("message")
                                        .and_then(Value::as_str)
                                        .unwrap_or("Codex request failed")
                                        .to_owned())
                                } else {
                                    Ok(message.get("result").cloned().unwrap_or(Value::Null))
                                };
                                let _ = sender.send(result);
                            }
                        }
                    }
                    continue;
                }
                // A message carrying both `id` and `method` is a server-initiated
                // request. Register its id so the WebView can only resolve
                // requests that actually arrived from Codex. Requests Jarvis
                // cannot present as a yes/no approval are rejected immediately
                // so the turn continues instead of waiting on a dialog.
                if let Some(id) = message.get("id") {
                    let method = message
                        .get("method")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_owned();
                    let params = message.get("params").cloned().unwrap_or(Value::Null);
                    if let Some(runtime) = weak.upgrade() {
                        if server_request_response(&method, &params, false).is_none() {
                            let _ = runtime
                                .write(&json!({
                                    "id": id,
                                    "error": {
                                        "code": -32601,
                                        "message": format!("Jarvis cannot answer {method}")
                                    }
                                }))
                                .await;
                            continue;
                        }
                        runtime
                            .server_requests
                            .lock()
                            .await
                            .insert(rpc_id_key(id), (method, params));
                    }
                }
                if let Some(runtime) = weak.upgrade() {
                    match message.get("method").and_then(Value::as_str) {
                        Some("turn/started") => {
                            *runtime.active_turn.write().await = message
                                .pointer("/params/turn/id")
                                .and_then(Value::as_str)
                                .map(str::to_owned);
                        }
                        Some("turn/completed") => *runtime.active_turn.write().await = None,
                        Some("thread/realtime/started") => {
                            runtime.voice_active.store(true, Ordering::SeqCst);
                            *runtime.voice_phase.write().await = "connected".to_owned();
                            *runtime.realtime_session_id.write().await = message
                                .pointer("/params/realtimeSessionId")
                                .and_then(Value::as_str)
                                .map(str::to_owned);
                        }
                        Some("thread/realtime/error") => {
                            runtime.voice_active.store(false, Ordering::SeqCst);
                            *runtime.voice_phase.write().await = "error".to_owned();
                        }
                        Some("thread/realtime/closed") => {
                            runtime.voice_active.store(false, Ordering::SeqCst);
                            *runtime.voice_phase.write().await = "closed".to_owned();
                            *runtime.realtime_session_id.write().await = None;
                        }
                        _ => {}
                    }
                }
                let _ = event_app.emit("codex-event", message);
            }
        });
        tauri::async_runtime::spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                eprintln!("codex stderr: {line}");
                if line.contains("ERROR") {
                    let _ = app.emit("codex-diagnostic", line);
                }
            }
        });
        Ok(runtime)
    }

    async fn write(&self, message: &Value) -> Result<(), String> {
        let mut payload = serde_json::to_vec(message).map_err(|error| error.to_string())?;
        payload.push(b'\n');
        let mut writer = self.writer.lock().await;
        writer
            .write_all(&payload)
            .await
            .map_err(|error| error.to_string())?;
        writer.flush().await.map_err(|error| error.to_string())
    }

    async fn request(&self, method: &str, params: Value) -> Result<Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (sender, receiver) = oneshot::channel();
        self.pending.lock().await.insert(id, sender);
        if let Err(error) = self
            .write(&json!({"id": id, "method": method, "params": params}))
            .await
        {
            self.pending.lock().await.remove(&id);
            return Err(error);
        }
        match timeout(Duration::from_secs(90), receiver).await {
            Ok(result) => result.map_err(|_| {
                format!(
                    "{method}: {}",
                    localized_text("响应通道关闭", "response channel closed")
                )
            })?,
            Err(_) => {
                // Drop the pending entry so a late or missing response cannot
                // accumulate stale senders in the map.
                self.pending.lock().await.remove(&id);
                Err(format!(
                    "{method}: {}",
                    localized_text("响应超时", "response timed out")
                ))
            }
        }
    }

    async fn notify(&self, method: &str, params: Value) -> Result<(), String> {
        self.write(&json!({"method": method, "params": params}))
            .await
    }

    async fn thread(&self) -> Result<String, String> {
        self.thread_id.read().await.clone().ok_or_else(|| {
            localized_text(
                "Jarvis 尚未连接 Codex 线程",
                "Jarvis is not connected to a Codex thread",
            )
            .to_owned()
        })
    }
}

fn codex_binary_path(app: &AppHandle) -> Result<PathBuf, String> {
    if let Ok(configured) = std::env::var("JARVIS_CODEX_BIN") {
        let path = PathBuf::from(configured);
        if path.is_file() {
            return Ok(path);
        }
    }
    if let Ok(resource_dir) = app.path().resource_dir() {
        let bundled = resource_dir.join("codex");
        if bundled.is_file() {
            return Ok(bundled);
        }
    }
    let mut candidates = vec![
        PathBuf::from("/Applications/ChatGPT.app/Contents/Resources/codex"),
        PathBuf::from("/Applications/Codex.app/Contents/Resources/codex"),
        PathBuf::from("/opt/homebrew/bin/codex"),
        PathBuf::from("/usr/local/bin/codex"),
    ];
    if let Ok(home) = std::env::var("HOME") {
        candidates.push(PathBuf::from(&home).join(".local/bin/codex"));
        candidates.push(PathBuf::from(home).join(".cargo/bin/codex"));
    }
    candidates
        .into_iter()
        .find(|path| path.is_file())
        .ok_or_else(|| {
            localized_text(
                "未找到 Codex 可执行文件；请安装 Codex，或设置 JARVIS_CODEX_BIN。",
                "Codex executable not found. Install Codex or set JARVIS_CODEX_BIN.",
            )
            .to_owned()
        })
}

async fn runtime(state: &State<'_, AppState>) -> Result<Arc<CodexRuntime>, String> {
    state.runtime.lock().await.clone().ok_or_else(|| {
        localized_text(
            "Jarvis runtime 尚未启动",
            "The Jarvis runtime has not started",
        )
        .to_owned()
    })
}

async fn direct_voice_info(state: &State<'_, AppState>) -> DirectVoiceInfo {
    let runtime = state.runtime.lock().await.clone();
    let Some(runtime) = runtime else {
        return DirectVoiceInfo {
            codex_connected: false,
            voice_active: false,
            phase: "standby".to_owned(),
            protocol: "Codex app-server V3 · WebRTC",
            thread_id: None,
            realtime_session_id: None,
        };
    };
    let phase = runtime.voice_phase.read().await.clone();
    let thread_id = runtime.thread_id.read().await.clone();
    let realtime_session_id = runtime.realtime_session_id.read().await.clone();
    DirectVoiceInfo {
        codex_connected: true,
        voice_active: runtime.voice_active.load(Ordering::SeqCst),
        phase,
        protocol: "Codex app-server V3 · WebRTC",
        thread_id,
        realtime_session_id,
    }
}

#[tauri::command]
async fn direct_voice_status(state: State<'_, AppState>) -> Result<DirectVoiceInfo, String> {
    Ok(direct_voice_info(&state).await)
}

fn wake_helper_path(app: &AppHandle) -> Result<PathBuf, String> {
    let relative = PathBuf::from("wake-helper/JarvisWakeListener.app");
    if let Ok(resource_dir) = app.path().resource_dir() {
        let bundled = resource_dir.join(&relative);
        if bundled.exists() {
            return Ok(bundled);
        }
    }
    let development = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(relative);
    if development.exists() {
        return Ok(development);
    }
    Err(localized_text("Jarvis 唤醒监听器未找到", "Jarvis wake listener not found").to_owned())
}

fn host_app_bundle_path(app: &AppHandle) -> Option<PathBuf> {
    let resource_dir = app.path().resource_dir().ok()?;
    let contents_dir = resource_dir.parent()?;
    let bundle = contents_dir.parent()?;
    (bundle.extension().and_then(|value| value.to_str()) == Some("app"))
        .then(|| bundle.to_path_buf())
}

async fn wake_status_value(state: &AppState) -> WakeStatus {
    WakeStatus {
        enabled: state.wake_enabled.load(Ordering::SeqCst),
        ready: state.wake_ready.load(Ordering::SeqCst),
        authorization: state.wake_authorization.read().await.clone(),
    }
}

fn start_wake_supervisor(app: AppHandle) {
    let state = app.state::<AppState>();
    if state.wake_supervisor_running.swap(true, Ordering::SeqCst) {
        return;
    }
    state.wake_enabled.store(true, Ordering::SeqCst);

    tauri::async_runtime::spawn(async move {
        let state = app.state::<AppState>();
        let helper = match wake_helper_path(&app) {
            Ok(path) => path,
            Err(error) => {
                *state.wake_authorization.write().await = error.clone();
                state.wake_enabled.store(false, Ordering::SeqCst);
                state.wake_supervisor_running.store(false, Ordering::SeqCst);
                let _ = app.emit("jarvis-wake-status", wake_status_value(&state).await);
                return;
            }
        };
        // A previous host may have exited while its LaunchServices helper
        // remained alive. Keep exactly one microphone listener.
        let _ = Command::new("/usr/bin/pkill")
            .args(["-x", "JarvisWakeListener"])
            .status()
            .await;

        let mut woke = false;
        while state.wake_enabled.load(Ordering::SeqCst) {
            state.wake_ready.store(false, Ordering::SeqCst);
            let event_file =
                std::env::temp_dir().join(format!("jarvis-wake-{}.jsonl", std::process::id()));
            let _ = fs::remove_file(&event_file);
            if let Err(error) = fs::write(&event_file, "") {
                *state.wake_authorization.write().await = format!(
                    "{}: {error}",
                    localized_text(
                        "无法创建唤醒事件通道",
                        "Could not create the wake event channel"
                    )
                );
                break;
            }
            if !state.wake_enabled.load(Ordering::SeqCst) {
                let _ = fs::remove_file(&event_file);
                break;
            }

            // LaunchServices is required so macOS attributes microphone and
            // speech-recognition permissions to the helper app bundle.
            let mut command = Command::new("/usr/bin/open");
            command
                .args(["-n", "-W"])
                .arg(&helper)
                .args(["--args", "--event-file"])
                .arg(&event_file);
            if let Some(host_app) = host_app_bundle_path(&app) {
                command.arg("--host-app").arg(host_app);
            }
            let mut child = match command
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .kill_on_drop(true)
                .spawn()
            {
                Ok(child) => child,
                Err(error) => {
                    *state.wake_authorization.write().await = format!(
                        "{}: {error}",
                        localized_text("无法启动唤醒监听器", "Could not start the wake listener")
                    );
                    break;
                }
            };
            state
                .wake_pid
                .store(child.id().unwrap_or(0), Ordering::SeqCst);
            // Read the event file incrementally: the helper appends one JSON
            // line per event, so only bytes past the previous offset are new.
            // A trailing partial line stays buffered until it is completed.
            let mut event_reader = fs::File::open(&event_file).ok();
            let mut unparsed: Vec<u8> = Vec::new();

            loop {
                if event_reader.is_none() {
                    event_reader = fs::File::open(&event_file).ok();
                }
                if let Some(reader) = event_reader.as_mut() {
                    let _ = reader.read_to_end(&mut unparsed);
                }
                if let Some(end) = unparsed.iter().rposition(|byte| *byte == b'\n') {
                    let complete: Vec<u8> = unparsed.drain(..=end).collect();
                    for line in complete.split(|byte| *byte == b'\n') {
                        if line.is_empty() {
                            continue;
                        }
                        let Ok(message) = serde_json::from_slice::<Value>(line) else {
                            continue;
                        };
                        match message.get("type").and_then(Value::as_str) {
                            Some("authorization") => {
                                let authorization = message
                                    .get("status")
                                    .and_then(Value::as_str)
                                    .unwrap_or("unknown");
                                *state.wake_authorization.write().await = authorization.to_owned();
                                // `notDetermined` means the helper has just asked
                                // macOS for access. Keep it alive so the native
                                // permission sheet can complete its callback.
                                if matches!(authorization, "denied" | "restricted") {
                                    state.wake_enabled.store(false, Ordering::SeqCst);
                                }
                            }
                            Some("ready") => {
                                state.wake_ready.store(true, Ordering::SeqCst);
                            }
                            Some("restarting") => {
                                state.wake_ready.store(false, Ordering::SeqCst);
                            }
                            Some("wake") => {
                                woke = true;
                                state.wake_enabled.store(false, Ordering::SeqCst);
                                state.wake_ready.store(false, Ordering::SeqCst);
                                raise_jarvis_window_after_wake(&app);
                            }
                            Some("error") => {
                                *state.wake_authorization.write().await = message
                                    .get("message")
                                    .and_then(Value::as_str)
                                    .unwrap_or("wake listener error")
                                    .to_owned();
                            }
                            _ => {}
                        }
                        let _ = app.emit("jarvis-wake-status", wake_status_value(&state).await);
                        if woke {
                            break;
                        }
                    }
                }
                if woke || !state.wake_enabled.load(Ordering::SeqCst) {
                    break;
                }
                if child.try_wait().ok().flatten().is_some() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(150)).await;
            }

            if woke || !state.wake_enabled.load(Ordering::SeqCst) {
                let _ = Command::new("/usr/bin/pkill")
                    .args(["-x", "JarvisWakeListener"])
                    .status()
                    .await;
            }
            let _ = child.wait().await;
            let _ = fs::remove_file(&event_file);
            state.wake_pid.store(0, Ordering::SeqCst);
            if woke || !state.wake_enabled.load(Ordering::SeqCst) {
                break;
            }
            tokio::time::sleep(Duration::from_secs(1)).await;
        }

        state.wake_ready.store(false, Ordering::SeqCst);
        state.wake_supervisor_running.store(false, Ordering::SeqCst);
        if woke {
            // The WebView owns the RTCPeerConnection, so wake only raises the
            // Jarvis surface and asks the renderer to begin the official Codex
            // app-server V3 Voice handshake. No keypress or UI automation.
            let _ = app.emit("jarvis-wake", json!({"ok": true}));
        }
        let _ = app.emit("jarvis-wake-status", wake_status_value(&state).await);
    });
}

#[tauri::command]
async fn arm_wake_listener(app: AppHandle) -> Result<WakeStatus, String> {
    start_wake_supervisor(app.clone());
    tokio::time::sleep(Duration::from_millis(80)).await;
    Ok(wake_status_value(&app.state::<AppState>()).await)
}

/// Terminate the wake listener and wait until the supervisor has observed
/// `wake_enabled = false`. The supervisor can cross this call in flight, so
/// the wait is what makes a subsequent mic grab reliable.
async fn kill_wake_listener(state: &AppState) {
    state.wake_enabled.store(false, Ordering::SeqCst);
    state.wake_ready.store(false, Ordering::SeqCst);
    let pid = state.wake_pid.swap(0, Ordering::SeqCst);
    if pid > 0 {
        let _ = Command::new("/bin/kill")
            .arg(pid.to_string())
            .status()
            .await;
    }
    let _ = Command::new("/usr/bin/pkill")
        .args(["-x", "JarvisWakeListener"])
        .status()
        .await;
    for _ in 0..15 {
        if !state.wake_supervisor_running.load(Ordering::SeqCst) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

#[tauri::command]
async fn disarm_wake_listener(app: AppHandle) -> Result<WakeStatus, String> {
    let state = app.state::<AppState>();
    kill_wake_listener(&state).await;
    // AVAudioEngine releases the input device asynchronously after SIGTERM.
    // Starting WebRTC in the same tick can otherwise fail with NotAllowedError.
    tokio::time::sleep(Duration::from_millis(350)).await;
    Ok(wake_status_value(&state).await)
}

#[tauri::command]
async fn wake_listener_status(app: AppHandle) -> WakeStatus {
    wake_status_value(&app.state::<AppState>()).await
}

#[tauri::command]
async fn consume_cold_wake(app: AppHandle, state: State<'_, AppState>) -> Result<bool, String> {
    if !state.cold_wake_pending.swap(false, Ordering::SeqCst) {
        return Ok(false);
    }
    // Replay a cold launch through the same external event path as a normal
    // warm wake, but only after the newly spawned listener fully releases mic.
    kill_wake_listener(&state).await;
    tokio::time::sleep(Duration::from_millis(350)).await;
    raise_jarvis_window_after_wake(&app);
    let _ = app.emit("jarvis-wake", json!({"ok": true, "cold": true}));
    Ok(true)
}

#[tauri::command]
fn default_workspace() -> Result<String, String> {
    if let Ok(configured) = std::env::var("JARVIS_WORKSPACE") {
        let path = PathBuf::from(configured);
        if path.is_dir() {
            return path
                .canonicalize()
                .map(|value| value.to_string_lossy().into_owned())
                .map_err(|error| {
                    format!(
                        "{}: {error}",
                        localized_text(
                            "无法读取 JARVIS_WORKSPACE",
                            "Could not read JARVIS_WORKSPACE"
                        )
                    )
                });
        }
    }
    if let Ok(home) = std::env::var("HOME") {
        let path = PathBuf::from(home);
        if path.is_dir() {
            return Ok(path.to_string_lossy().into_owned());
        }
    }
    std::env::current_dir()
        .map(|value| value.to_string_lossy().into_owned())
        .map_err(|error| {
            format!(
                "{}: {error}",
                localized_text(
                    "无法确定默认工作目录",
                    "Could not determine the default workspace"
                )
            )
        })
}

fn validated_workspace(cwd: &str) -> Result<String, String> {
    let path = PathBuf::from(cwd);
    if !path.is_dir() {
        return Err(format!(
            "{}: {cwd}",
            localized_text(
                "工作目录不存在或不是文件夹",
                "Workspace does not exist or is not a directory"
            )
        ));
    }
    path.canonicalize()
        .map(|value| value.to_string_lossy().into_owned())
        .map_err(|error| {
            format!(
                "{}: {error}",
                localized_text("无法读取工作目录", "Could not read the workspace")
            )
        })
}

async fn terminate_runtime(state: &AppState) -> Result<(), String> {
    if let Some(runtime) = state.runtime.lock().await.take() {
        runtime
            .child
            .lock()
            .await
            .kill()
            .await
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}

async fn spawn_initialized_runtime(
    app: AppHandle,
    permission_mode: PermissionMode,
    workspace: String,
) -> Result<Arc<CodexRuntime>, String> {
    let runtime = CodexRuntime::spawn(app, permission_mode, workspace).await?;
    runtime.request("initialize", json!({
        "clientInfo": {"name": "jarvis-codex", "title": "Jarvis Codex", "version": env!("CARGO_PKG_VERSION")},
        "capabilities": {"experimentalApi": true}
    })).await?;
    runtime.notify("initialized", json!({})).await?;
    Ok(runtime)
}

async fn ensure_runtime(
    app: AppHandle,
    state: &State<'_, AppState>,
    cwd: &str,
    resume_thread_id: Option<&str>,
    permission_mode: PermissionMode,
) -> Result<Arc<CodexRuntime>, String> {
    let cwd = validated_workspace(cwd)?;
    let existing = { state.runtime.lock().await.clone() };
    if let Some(existing) = existing {
        if existing.permission_mode == permission_mode && existing.workspace == cwd {
            return Ok(existing);
        }
        terminate_runtime(state).await?;
    }
    let profile = permission_mode.profile();
    let runtime = spawn_initialized_runtime(app, permission_mode, cwd.clone()).await?;
    let thread_options = json!({
        "cwd": cwd,
        "approvalPolicy": profile.approval_policy,
        "sandbox": profile.sandbox,
        "baseInstructions": format!(
            "You are Codex speaking through the local Jarvis interface. Keep voice replies concise and natural, execute real tasks with Codex tools when asked, report progress while work continues, and accept spoken corrections in the same thread. When a task needs a Mac app or website that has no CLI, API, or connector, use Computer Use (cua_repl) to operate it; before sending messages, purchasing, deleting data, or other irreversible actions, state what you will do and wait for the user's spoken confirmation. Delegate long or parallel work to sub-agents when that finishes the task faster. {}",
            profile.instructions
        )
    });
    let started = if let Some(thread_id) = resume_thread_id.filter(|value| !value.trim().is_empty())
    {
        let mut resume_options = thread_options.clone();
        resume_options["threadId"] = Value::String(thread_id.to_owned());
        match runtime.request("thread/resume", resume_options).await {
            Ok(resumed) => resumed,
            Err(_) => {
                let mut start_options = thread_options;
                start_options["ephemeral"] = Value::Bool(false);
                runtime.request("thread/start", start_options).await?
            }
        }
    } else {
        let mut start_options = thread_options;
        start_options["ephemeral"] = Value::Bool(false);
        runtime.request("thread/start", start_options).await?
    };
    let thread_id = started
        .pointer("/thread/id")
        .and_then(Value::as_str)
        .ok_or_else(|| localized_text("Codex 未返回 threadId", "Codex did not return threadId"))?
        .to_owned();
    *runtime.thread_id.write().await = Some(thread_id.clone());
    *state.runtime.lock().await = Some(runtime.clone());
    Ok(runtime)
}

#[tauri::command]
async fn start_jarvis(
    app: AppHandle,
    state: State<'_, AppState>,
    cwd: String,
    thread_id: Option<String>,
    permission_mode: PermissionMode,
) -> Result<SessionInfo, String> {
    let runtime = ensure_runtime(app, &state, &cwd, thread_id.as_deref(), permission_mode).await?;
    let thread_id = runtime.thread().await?;
    Ok(SessionInfo { thread_id, cwd })
}

#[tauri::command]
async fn list_codex_voices(
    app: AppHandle,
    state: State<'_, AppState>,
    cwd: String,
    permission_mode: PermissionMode,
) -> Result<VoiceCatalog, String> {
    let workspace = validated_workspace(&cwd)?;
    let existing = state.runtime.lock().await.clone();
    let runtime = match existing {
        Some(runtime)
            if runtime.permission_mode == permission_mode && runtime.workspace == workspace =>
        {
            runtime
        }
        _ => spawn_initialized_runtime(app, permission_mode, workspace).await?,
    };
    let response = runtime
        .request("thread/realtime/listVoices", json!({}))
        .await?;
    let catalog = response.get("voices").ok_or_else(|| {
        localized_text(
            "Codex 未返回可用音色",
            "Codex did not return available voices",
        )
        .to_owned()
    })?;
    let mut seen = HashSet::new();
    let mut voices = Vec::new();
    for group in ["v1", "v2"] {
        if let Some(entries) = catalog.get(group).and_then(Value::as_array) {
            for entry in entries {
                if let Some(voice) = entry.as_str() {
                    if seen.insert(voice.to_owned()) {
                        voices.push(voice.to_owned());
                    }
                }
            }
        }
    }
    if voices.is_empty() {
        return Err(localized_text(
            "Codex 返回了空音色列表",
            "Codex returned an empty voice list",
        )
        .to_owned());
    }
    let default_voice = catalog
        .get("defaultV1")
        .and_then(Value::as_str)
        .filter(|voice| seen.contains(*voice))
        .unwrap_or(&voices[0])
        .to_owned();
    Ok(VoiceCatalog {
        voices,
        default_voice,
    })
}

#[tauri::command]
async fn start_codex_voice(
    app: AppHandle,
    state: State<'_, AppState>,
    cwd: String,
    thread_id: Option<String>,
    permission_mode: PermissionMode,
    sdp: String,
    voice: Option<String>,
) -> Result<DirectVoiceInfo, String> {
    if !sdp.starts_with("v=0") {
        return Err(localized_text("WebRTC SDP offer 无效", "Invalid WebRTC SDP offer").to_owned());
    }
    let runtime = ensure_runtime(app, &state, &cwd, thread_id.as_deref(), permission_mode).await?;
    let thread_id = runtime.thread().await?;
    if runtime.voice_active.load(Ordering::SeqCst) {
        let _ = runtime
            .request("thread/realtime/stop", json!({"threadId": thread_id}))
            .await;
    }
    *runtime.voice_phase.write().await = "starting".to_owned();
    runtime.voice_active.store(false, Ordering::SeqCst);
    *runtime.realtime_session_id.write().await = None;

    let mut params = json!({
        "threadId": thread_id,
        "outputModality": "audio",
        "version": "v3",
        "includeStartupContext": true,
        "clientManagedHandoffs": false,
        // STOP must be final. Flushing the tail can create a new Codex turn
        // after the user has already stopped the session.
        "flushTranscriptTailOnSessionEnd": false,
        "codexResponsesAsItems": false,
        "codexResponseHandoffMode": "commentary",
        "prompt": "Speak naturally and briefly. Do not say generic waiting or checking filler such as 'wait', 'checking', '稍等', or '我看看'. When delegating to Codex, give at most one concrete acknowledgement, then stay silent until Codex provides real progress or a final answer. Never imply completion before receiving the Codex result.",
        "transport": {"type": "webrtc", "sdp": sdp}
    });
    if let Some(voice) = voice.filter(|value| !value.trim().is_empty()) {
        params["voice"] = Value::String(voice);
    }
    if let Err(error) = runtime.request("thread/realtime/start", params).await {
        *runtime.voice_phase.write().await = "error".to_owned();
        return Err(format!(
            "{}: {error}",
            localized_text("Codex Voice V3 启动失败", "Could not start Codex Voice V3")
        ));
    }
    Ok(direct_voice_info(&state).await)
}

#[tauri::command]
async fn stop_codex_voice(state: State<'_, AppState>) -> Result<DirectVoiceInfo, String> {
    let Ok(runtime) = runtime(&state).await else {
        return Ok(direct_voice_info(&state).await);
    };
    let thread_id = runtime.thread().await?;
    *runtime.voice_phase.write().await = "stopping".to_owned();
    let result = runtime
        .request("thread/realtime/stop", json!({"threadId": thread_id}))
        .await;
    runtime.voice_active.store(false, Ordering::SeqCst);
    *runtime.voice_phase.write().await = "closed".to_owned();
    *runtime.realtime_session_id.write().await = None;
    result?;
    Ok(direct_voice_info(&state).await)
}

#[tauri::command]
async fn append_codex_voice_text(state: State<'_, AppState>, text: String) -> Result<(), String> {
    let text = text.trim();
    if text.is_empty() {
        return Err(localized_text("Voice 文本不能为空", "Voice text cannot be empty").to_owned());
    }
    let runtime = runtime(&state).await?;
    if !runtime.voice_active.load(Ordering::SeqCst) {
        return Err(
            localized_text("Codex Voice 尚未连接", "Codex Voice is not connected").to_owned(),
        );
    }
    let thread_id = runtime.thread().await?;
    runtime
        .request(
            "thread/realtime/appendText",
            json!({"threadId": thread_id, "role": "user", "text": text}),
        )
        .await?;
    Ok(())
}

#[tauri::command]
async fn send_text(state: State<'_, AppState>, text: String) -> Result<(), String> {
    let runtime = runtime(&state).await?;
    let thread_id = runtime.thread().await?;
    runtime
        .request(
            "turn/start",
            json!({
                "threadId": thread_id,
                "input": [{"type": "text", "text": text, "text_elements": []}]
            }),
        )
        .await?;
    Ok(())
}

#[tauri::command]
async fn stop_all(state: State<'_, AppState>) -> Result<(), String> {
    let Ok(runtime) = runtime(&state).await else {
        return Ok(());
    };
    let thread_id = runtime.thread().await?;
    // A realtime handoff and STOP can cross in flight. Re-check briefly so a
    // turn that starts just after realtime/stop is interrupted as well, but
    // exit early once two consecutive checks see no active turn.
    let mut interrupted_turn: Option<String> = None;
    let mut idle_checks = 0;
    for _ in 0..6 {
        if let Some(turn_id) = runtime.active_turn.read().await.clone() {
            idle_checks = 0;
            if interrupted_turn.as_deref() != Some(turn_id.as_str()) {
                let _ = runtime
                    .request(
                        "turn/interrupt",
                        json!({"threadId": thread_id, "turnId": turn_id}),
                    )
                    .await;
                interrupted_turn = Some(turn_id);
            }
        } else {
            idle_checks += 1;
            if idle_checks >= 2 {
                break;
            }
        }
        tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    }
    if let Ok(background) = runtime
        .request(
            "thread/backgroundTerminals/list",
            json!({"threadId": thread_id, "limit": 100}),
        )
        .await
    {
        if let Some(terminals) = background.get("data").and_then(Value::as_array) {
            for terminal in terminals {
                if let Some(process_id) = terminal.get("processId").and_then(Value::as_str) {
                    let _ = runtime
                        .request(
                            "thread/backgroundTerminals/terminate",
                            json!({"threadId": thread_id, "processId": process_id}),
                        )
                        .await;
                }
            }
        }
    }
    Ok(())
}

fn rpc_id_key(value: &Value) -> String {
    match value {
        Value::String(text) => format!("str:{text}"),
        other => format!("num:{other}"),
    }
}

#[tauri::command]
async fn resolve_server_request(
    state: State<'_, AppState>,
    request_id: Value,
    approved: bool,
) -> Result<(), String> {
    let runtime = runtime(&state).await?;
    // Only server-initiated requests observed on the Codex stream may be
    // resolved; this removes arbitrary or replayed approval ids.
    let unknown = || {
        localized_text(
            "未知或已处理的审批请求",
            "Unknown or already resolved approval request",
        )
        .to_owned()
    };
    let (method, params) = runtime
        .server_requests
        .lock()
        .await
        .remove(&rpc_id_key(&request_id))
        .ok_or_else(unknown)?;
    let result = server_request_response(&method, &params, approved).ok_or_else(unknown)?;
    runtime
        .write(&json!({"id": request_id, "result": result}))
        .await
}

/// Builds the app-server reply for an approval-style server request, or
/// `None` when the method cannot be answered with a yes/no decision.
fn server_request_response(method: &str, params: &Value, approved: bool) -> Option<Value> {
    match method {
        "item/commandExecution/requestApproval" | "item/fileChange/requestApproval" => {
            Some(json!({"decision": if approved {"accept"} else {"decline"}}))
        }
        "execCommandApproval" | "applyPatchApproval" => {
            Some(json!({"decision": if approved {"approved"} else {"denied"}}))
        }
        "item/permissions/requestApproval" => Some(if approved {
            json!({"permissions": params.get("permissions").cloned().unwrap_or_else(|| json!({})), "scope": "turn"})
        } else {
            json!({"permissions": {}})
        }),
        "mcpServer/elicitation/request" => Some(if !approved {
            json!({"action": "decline"})
        } else if params.get("mode").and_then(Value::as_str) == Some("url") {
            json!({"action": "accept"})
        } else {
            json!({"action": "accept", "content": elicitation_accept_content(params)})
        }),
        _ => None,
    }
}

/// Fills an accepted MCP form with its declared defaults; boolean fields
/// without a default are confirmations, so accepting sets them to true.
fn elicitation_accept_content(params: &Value) -> Value {
    let mut content = serde_json::Map::new();
    if let Some(properties) = params
        .pointer("/requestedSchema/properties")
        .and_then(Value::as_object)
    {
        for (name, schema) in properties {
            if let Some(default) = schema.get("default").filter(|value| !value.is_null()) {
                content.insert(name.clone(), default.clone());
            } else if schema.get("type").and_then(Value::as_str) == Some("boolean") {
                content.insert(name.clone(), Value::Bool(true));
            }
        }
    }
    Value::Object(content)
}

#[tauri::command]
async fn shutdown(state: State<'_, AppState>) -> Result<(), String> {
    terminate_runtime(&state).await
}

#[tauri::command]
async fn quit_jarvis(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    // Graceful teardown: release the microphone listener and the Codex
    // app-server child before exiting.
    kill_wake_listener(&state).await;
    let _ = terminate_runtime(&state).await;
    app.exit(0);
    Ok(())
}

#[tauri::command]
fn autostart_enabled(app: AppHandle) -> bool {
    use tauri_plugin_autostart::ManagerExt;
    app.autolaunch().is_enabled().unwrap_or(false)
}

#[tauri::command]
fn set_autostart(app: AppHandle, enabled: bool) -> Result<(), String> {
    use tauri_plugin_autostart::ManagerExt;
    let launcher = app.autolaunch();
    let result = if enabled {
        launcher.enable()
    } else {
        launcher.disable()
    };
    result.map_err(|error| error.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let arguments: Vec<String> = std::env::args().collect();
    let cold_wake_pending = arguments.iter().any(|argument| argument == "--jarvis-wake");
    let background_start = arguments.iter().any(|argument| argument == "--background");
    let mut builder = tauri::Builder::default();
    #[cfg(desktop)]
    {
        // This must be the first plugin so a duplicate exits before it can
        // register another tray, hotkey, wake listener, or Codex runtime.
        builder = builder.plugin(tauri_plugin_single_instance::init(
            |app, arguments, _cwd| {
                if should_raise_second_instance(&arguments) {
                    raise_jarvis_window(app);
                }
            },
        ));
    }
    let app = builder
        .manage(AppState {
            runtime: Mutex::new(None),
            cold_wake_pending: AtomicBool::new(cold_wake_pending),
            background_start,
            wake_enabled: AtomicBool::new(false),
            wake_ready: AtomicBool::new(false),
            wake_supervisor_running: AtomicBool::new(false),
            wake_pid: AtomicU32::new(0),
            wake_authorization: RwLock::new("notDetermined".to_owned()),
            compact_scene: AtomicBool::new(false),
            tray_menu_items: std::sync::Mutex::new(None),
        })
        .invoke_handler(tauri::generate_handler![
            direct_voice_status,
            arm_wake_listener,
            disarm_wake_listener,
            wake_listener_status,
            consume_cold_wake,
            default_workspace,
            startup_is_background,
            current_scene_mode,
            toggle_compact_scene,
            prepare_scene_window_resize,
            settle_scene_window,
            finish_scene_window_resize,
            request_microphone_permission,
            start_jarvis,
            list_codex_voices,
            start_codex_voice,
            stop_codex_voice,
            append_codex_voice_text,
            send_text,
            stop_all,
            resolve_server_request,
            shutdown,
            quit_jarvis,
            autostart_enabled,
            set_autostart,
            set_app_language
        ])
        .setup(move |app| {
            use tauri::{
                menu::{Menu, MenuItem, PredefinedMenuItem},
                tray::TrayIconBuilder,
            };
            use tauri_plugin_autostart::MacosLauncher;
            #[cfg(target_os = "macos")]
            use tauri_plugin_global_shortcut::{Code, Modifiers, Shortcut, ShortcutState};
            app.handle().plugin(tauri_plugin_autostart::init(
                MacosLauncher::LaunchAgent,
                Some(vec!["--background"]),
            ))?;
            // Autostart is opt-in from the renderer (settings toggle), not
            // forced on every launch.

            // Jarvis lives in the status bar, not the Dock. Accessory policy
            // removes the Dock icon; the tray is the way back to the window.
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);

            #[cfg(target_os = "macos")]
            {
                let summon_shortcut = Shortcut::new(Some(Modifiers::SUPER), Code::KeyJ);
                app.handle().plugin(
                    tauri_plugin_global_shortcut::Builder::new()
                        .with_shortcut(summon_shortcut)?
                        .with_handler(|app, shortcut, event| {
                            if event.state() == ShortcutState::Pressed
                                && shortcut.matches(Modifiers::SUPER, Code::KeyJ)
                            {
                                raise_jarvis_window(app);
                            }
                        })
                        .build(),
                )?;
            }

            let show_item = MenuItem::with_id(app, "tray-show", "打开 Jarvis", true, None::<&str>)?;
            let wake_item =
                MenuItem::with_id(app, "tray-wake", "开始语音对话", true, None::<&str>)?;
            let stop_item =
                MenuItem::with_id(app, "tray-stop", "停止当前任务", true, None::<&str>)?;
            let compact_item =
                MenuItem::with_id(app, "tray-compact", "紧凑场景", true, None::<&str>)?;
            let settings_item =
                MenuItem::with_id(app, "tray-settings", "设置…", true, None::<&str>)?;
            let primary_separator = PredefinedMenuItem::separator(app)?;
            let quit_separator = PredefinedMenuItem::separator(app)?;
            let quit_item = MenuItem::with_id(app, "tray-quit", "退出 Jarvis", true, None::<&str>)?;
            let tray_menu = Menu::with_items(
                app,
                &[
                    &show_item,
                    &wake_item,
                    &stop_item,
                    &primary_separator,
                    &compact_item,
                    &settings_item,
                    &quit_separator,
                    &quit_item,
                ],
            )?;
            if let Ok(mut menu_items) = app.state::<AppState>().tray_menu_items.lock() {
                *menu_items = Some(TrayMenuItems {
                    show: show_item.clone(),
                    wake: wake_item.clone(),
                    stop: stop_item.clone(),
                    compact: compact_item.clone(),
                    settings: settings_item.clone(),
                    quit: quit_item.clone(),
                });
            }
            let tray_icon = tauri::include_image!("./icons/tray-template.png");
            let tray_builder = TrayIconBuilder::new()
                .icon(tray_icon)
                .icon_as_template(true)
                .menu(&tray_menu)
                .tooltip("Jarvis Codex")
                .show_menu_on_left_click(true)
                .on_menu_event(|app, event| match event.id().as_ref() {
                    "tray-show" => raise_jarvis_window_after_menu(app),
                    "tray-compact" => {
                        toggle_scene_mode(app);
                        raise_jarvis_window(app);
                    }
                    "tray-wake" => {
                        raise_jarvis_window(app);
                        let _ = app.emit("jarvis-tray-wake", ());
                    }
                    "tray-stop" => {
                        let _ = app.emit("jarvis-tray-stop", ());
                    }
                    "tray-settings" => {
                        if app.state::<AppState>().compact_scene.load(Ordering::SeqCst) {
                            set_scene_mode(app, SceneMode::Full);
                        }
                        raise_jarvis_window(app);
                        let _ = app.emit("jarvis-tray-settings", ());
                    }
                    "tray-quit" => {
                        let app = app.clone();
                        tauri::async_runtime::spawn(async move {
                            let state = app.state::<AppState>();
                            kill_wake_listener(&state).await;
                            let _ = terminate_runtime(&state).await;
                            app.exit(0);
                        });
                    }
                    _ => {}
                });
            let _tray = tray_builder.build(app)?;

            if let Some(window) = app.get_webview_window("main") {
                if background_start {
                    let _ = window.hide();
                } else {
                    raise_jarvis_window(app.handle());
                }
            }
            if background_start {
                start_wake_supervisor(app.handle().clone());
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Jarvis Codex");
    app.run(|app_handle, event| {
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Reopen { .. } = event {
            raise_jarvis_window(app_handle);
        }
    });
}
