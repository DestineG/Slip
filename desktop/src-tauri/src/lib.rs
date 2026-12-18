use notify::{Config, Event, RecommendedWatcher, RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use slip_core::{
    three_way_merge, Block, BlockInput, MergeResult, MetaDoc, NoteReadView, NoteSummary, SlipError,
    SlipStore,
};
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, State, WindowEvent};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Prefs {
    #[serde(default = "medium", deserialize_with = "font_size")]
    pub body_font_size: String,
    #[serde(default)]
    autostart_registered_command: Option<String>,
    #[serde(default = "default_theme")]
    pub theme: String,
    #[serde(default)]
    pub always_on_top: bool,
    pub window_x: Option<i32>,
    pub window_y: Option<i32>,
    pub window_w: Option<u32>,
    pub window_h: Option<u32>,
    #[serde(default = "default_hotkey")]
    pub hotkey: String,
}

fn default_theme() -> String {
    "paper".to_string()
}

fn default_hotkey() -> String {
    "Ctrl+Alt+N".to_string()
}

impl Default for Prefs {
    fn default() -> Self {
        Self {
            theme: default_theme(),
            body_font_size: medium(),
            autostart_registered_command: None,
            always_on_top: false,
            window_x: None,
            window_y: None,
            window_w: Some(388),
            window_h: Some(580),
            hotkey: default_hotkey(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct FsChangedPayload {
    note_id: Option<String>,
}

struct AppState {
    store: SlipStore,
    prefs_path: PathBuf,
    prefs: Mutex<Prefs>,
    quitting: Arc<AtomicBool>,
    _watcher: Mutex<Option<RecommendedWatcher>>,
}

fn map_err(e: SlipError) -> String {
    serde_json::json!({
        "code": e.code(),
        "message": e.to_string(),
    })
    .to_string()
}

fn load_prefs_from_disk(path: &PathBuf) -> Prefs {
    fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str::<Prefs>(&s).ok())
        .unwrap_or_default()
}

fn medium() -> String {
    "medium".into()
}

fn font_size<'de, D: serde::Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    Ok(match serde_json::Value::deserialize(d)?.as_str() {
        Some(size @ ("small" | "large")) => size.into(),
        _ => medium(),
    })
}

fn optional_font_size<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    font_size(d).map(Some)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PrefsPatch {
    theme: Option<String>,
    always_on_top: Option<bool>,
    #[serde(default, deserialize_with = "optional_font_size")]
    body_font_size: Option<String>,
}

fn merge_prefs(mut prefs: Prefs, patch: PrefsPatch) -> Prefs {
    if let Some(theme) = patch.theme {
        prefs.theme = theme;
    }
    if let Some(pin) = patch.always_on_top {
        prefs.always_on_top = pin;
    }
    if let Some(size) = patch.body_font_size {
        prefs.body_font_size = size;
    }
    prefs
}

fn persist_prefs_to_disk(path: &PathBuf, prefs: &Prefs) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, serde_json::to_vec_pretty(prefs)?)?;
    fs::rename(tmp, path)
}

#[tauri::command]
fn get_meta(state: State<'_, AppState>) -> Result<MetaDoc, String> {
    state.store.get_meta().map_err(map_err)
}

#[tauri::command]
fn set_active_note(state: State<'_, AppState>, note_id: String) -> Result<MetaDoc, String> {
    state.store.set_active_note(&note_id).map_err(map_err)
}

#[tauri::command]
fn reorder_notes(state: State<'_, AppState>, note_order: Vec<String>) -> Result<MetaDoc, String> {
    state.store.reorder_notes(note_order).map_err(map_err)
}

#[tauri::command]
fn delete_note(
    state: State<'_, AppState>,
    note_id: String,
    expected_rev: u64,
) -> Result<MetaDoc, String> {
    state
        .store
        .delete_note(&note_id, expected_rev)
        .map_err(map_err)
}

#[tauri::command]
fn list_notes(
    state: State<'_, AppState>,
    include_archived: bool,
) -> Result<Vec<NoteSummary>, String> {
    state.store.list_notes(include_archived).map_err(map_err)
}

#[tauri::command]
fn read_note(state: State<'_, AppState>, note_id: String) -> Result<NoteReadView, String> {
    state.store.read_note(&note_id).map_err(map_err)
}

#[tauri::command]
fn create_note(
    state: State<'_, AppState>,
    title: String,
    color: Option<String>,
) -> Result<NoteReadView, String> {
    state
        .store
        .create_note(title, color, Vec::new(), None)
        .map_err(map_err)
}

#[tauri::command]
fn save_blocks(
    state: State<'_, AppState>,
    note_id: String,
    expected_rev: u64,
    blocks: Vec<BlockInput>,
    title: Option<String>,
    color: Option<String>,
) -> Result<NoteReadView, String> {
    state
        .store
        .save_blocks(&note_id, expected_rev, blocks, title, color, None)
        .map_err(map_err)
}

#[tauri::command]
fn archive_note(
    state: State<'_, AppState>,
    note_id: String,
    expected_rev: Option<u64>,
    archived: bool,
) -> Result<NoteReadView, String> {
    state
        .store
        .archive_note(&note_id, expected_rev, None, archived, None)
        .map_err(map_err)
}

#[tauri::command]
fn merge_blocks(base: Vec<Block>, local: Vec<Block>, remote: Vec<Block>) -> MergeResult {
    three_way_merge(&base, &local, &remote)
}

#[tauri::command]
fn get_prefs(state: State<'_, AppState>) -> Prefs {
    state.prefs.lock().unwrap().clone()
}

#[tauri::command]
fn patch_prefs(
    app: AppHandle,
    state: State<'_, AppState>,
    patch: PrefsPatch,
) -> Result<Prefs, String> {
    let mut guard = state.prefs.lock().unwrap();
    commit_patch(
        &mut guard,
        patch,
        |value| {
            app.get_webview_window("main")
                .ok_or("主窗口不可用")?
                .set_always_on_top(value)
                .map_err(|e| e.to_string())
        },
        |next| {
            persist_prefs_to_disk(&state.prefs_path, next).map_err(|e| format!("保存偏好失败 {e}"))
        },
    )
}

fn commit_patch(
    current: &mut Prefs,
    patch: PrefsPatch,
    mut set_pin: impl FnMut(bool) -> Result<(), String>,
    persist: impl FnOnce(&Prefs) -> Result<(), String>,
) -> Result<Prefs, String> {
    let pin = patch.always_on_top;
    let next = merge_prefs(current.clone(), patch);
    if let Some(value) = pin {
        set_pin(value)?;
    }
    if let Err(error) = persist(&next) {
        if pin.is_some() {
            set_pin(current.always_on_top).map_err(|e| format!("{error}，恢复置顶失败 {e}"))?;
        }
        return Err(error);
    }
    *current = next.clone();
    Ok(next)
}

#[cfg(windows)]
fn explorer_path(root: Option<std::ffi::OsString>) -> PathBuf {
    root.map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"))
        .join("explorer.exe")
}

#[tauri::command]
fn get_app_info(state: State<'_, AppState>) -> serde_json::Value {
    serde_json::json!({"version":env!("CARGO_PKG_VERSION"),"dataDir":state.store.root().display().to_string()})
}

#[tauri::command]
async fn open_data_dir(state: State<'_, AppState>) -> Result<(), String> {
    let dir = state.store.root();
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    #[cfg(windows)]
    let program = explorer_path(std::env::var_os("SystemRoot"));
    #[cfg(not(windows))]
    let program = if cfg!(target_os = "macos") {
        "open"
    } else {
        "xdg-open"
    };
    std::process::Command::new(program)
        .arg(dir)
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

mod startup;

#[tauri::command]
fn hide_window(app: AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.hide();
    }
}

fn toggle_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let visible = win.is_visible().unwrap_or(false);
        let minimized = win.is_minimized().unwrap_or(false);
        if visible && !minimized {
            let _ = win.hide();
        } else {
            let _ = win.unminimize();
            let _ = win.show();
            let _ = win.set_focus();
        }
    }
}

fn show_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

fn apply_saved_window_geometry(app: &AppHandle, prefs: &Prefs) {
    let Some(win) = app.get_webview_window("main") else {
        return;
    };
    let _ = win.set_always_on_top(prefs.always_on_top);

    let w = prefs.window_w.unwrap_or(388).clamp(290, 960);
    let h = prefs.window_h.unwrap_or(580).clamp(320, 1200);
    let _ = win.set_size(PhysicalSize::new(w, h));

    let monitors = win.available_monitors().unwrap_or_default();
    if let (Some(x), Some(y)) = (prefs.window_x, prefs.window_y) {
        let inside_any = monitors.iter().any(|m| {
            let mp = m.position();
            let ms = m.size();
            x + 80 >= mp.x
                && x <= mp.x + ms.width as i32 - 80
                && y >= mp.y - 20
                && y <= mp.y + ms.height as i32 - 80
        });
        if inside_any {
            let _ = win.set_position(PhysicalPosition::new(x, y));
            return;
        }
    }

    // Default first-run placement: right edge of primary monitor with breathing room
    if let Ok(Some(primary)) = win.primary_monitor() {
        let mp = primary.position();
        let ms = primary.size();
        let target_x = mp.x + (ms.width as i32) - (w as i32) - 44;
        let target_y = mp.y + 72;
        let _ = win.set_position(PhysicalPosition::new(target_x.max(mp.x + 20), target_y));
    }
}

fn setup_watcher(app: AppHandle, notes_dir: PathBuf) -> Option<RecommendedWatcher> {
    let last_emit = Arc::new(Mutex::new(Instant::now() - Duration::from_secs(10)));
    let emit_guard = last_emit.clone();

    let mut watcher = RecommendedWatcher::new(
        move |res: Result<Event, notify::Error>| {
            let Ok(ev) = res else { return };
            let mut changed_note: Option<String> = None;
            let mut relevant = false;
            for p in &ev.paths {
                let is_json = p.extension().and_then(|e| e.to_str()) == Some("json");
                if !is_json {
                    continue;
                }
                if let Some(stem) = p.file_stem().and_then(|s| s.to_str()) {
                    // Ignore temporary atomic files
                    if stem.contains(".tmp.") || stem.contains(".bak.") {
                        continue;
                    }
                    relevant = true;
                    if stem != "meta" {
                        changed_note = Some(stem.to_string());
                    }
                }
            }
            if !relevant {
                return;
            }
            let mut last = emit_guard.lock().unwrap();
            if last.elapsed() < Duration::from_millis(90) {
                return;
            }
            *last = Instant::now();
            let _ = app.emit(
                "slip:fs-changed",
                FsChangedPayload {
                    note_id: changed_note,
                },
            );
        },
        Config::default(),
    )
    .ok()?;

    let _ = watcher.watch(&notes_dir, RecursiveMode::NonRecursive);
    Some(watcher)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let store = SlipStore::open_default().expect("failed to initialize SlipStore");
    let prefs_path = store.root().join("prefs.json");
    let initial_prefs = load_prefs_from_disk(&prefs_path);
    let quitting = Arc::new(AtomicBool::new(false));
    let notes_dir = store.root().join("notes");

    let app_state = AppState {
        store,
        prefs_path,
        prefs: Mutex::new(initial_prefs.clone()),
        quitting: quitting.clone(),
        _watcher: Mutex::new(None),
    };

    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main_window(app);
        }))
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .manage(app_state)
        .setup(move |app| {
            let handle = app.handle().clone();
            apply_saved_window_geometry(&handle, &initial_prefs);

            // File system watcher for external CLI/MCP edits
            if let Some(w) = setup_watcher(handle.clone(), notes_dir.clone()) {
                let state = app.state::<AppState>();
                *state._watcher.lock().unwrap() = Some(w);
            }

            // System tray
            let show_item = MenuItem::with_id(
                app,
                "toggle",
                "显示 / 隐藏 (Ctrl+Alt+N)",
                true,
                None::<&str>,
            )?;
            let new_item = MenuItem::with_id(app, "new_note", "新建便签", true, None::<&str>)?;
            let pin_item = MenuItem::with_id(app, "toggle_pin", "置顶切换", true, None::<&str>)?;
            let settings_item = MenuItem::with_id(app, "settings", "设置", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "退出 Slip", true, None::<&str>)?;
            let menu = Menu::with_items(
                app,
                &[&show_item, &new_item, &pin_item, &settings_item, &quit_item],
            )?;

            let mut tray_builder = TrayIconBuilder::with_id("slip-tray")
                .menu(&menu)
                .tooltip("Slip · 轻笺")
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "toggle" => toggle_main_window(app),
                    "new_note" => {
                        show_main_window(app);
                        let _ = app.emit("slip:tray-new-note", ());
                    }
                    "settings" => {
                        show_main_window(app);
                        let _ = app.emit("slip:open-settings", ());
                    }
                    "toggle_pin" => {
                        let _ = app.emit("slip:tray-toggle-pin", ());
                    }
                    "quit" => {
                        let _ = app.emit("slip:flush-before-quit", ());
                        let app_clone = app.clone();
                        let state = app.state::<AppState>();
                        state.quitting.store(true, Ordering::SeqCst);
                        std::thread::spawn(move || {
                            std::thread::sleep(Duration::from_millis(160));
                            app_clone.exit(0);
                        });
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        toggle_main_window(tray.app_handle());
                    }
                });

            if let Some(icon) = app.default_window_icon() {
                tray_builder = tray_builder.icon(icon.clone());
            }
            let _ = tray_builder.build(app);

            // Global shortcut Ctrl+Alt+N (graceful fallback if occupied)
            let shortcut = Shortcut::new(Some(Modifiers::CONTROL | Modifiers::ALT), Code::KeyN);
            let sc_handle = handle.clone();
            let _ = app
                .global_shortcut()
                .on_shortcut(shortcut, move |_app, _sc, ev| {
                    if ev.state() == ShortcutState::Pressed {
                        toggle_main_window(&sc_handle);
                    }
                });

            // Persist window position & hide to tray on close
            if let Some(win) = app.get_webview_window("main") {
                let win_handle = handle.clone();
                let quit_flag = quitting.clone();
                win.on_window_event(move |event| match event {
                    WindowEvent::CloseRequested { api, .. } => {
                        if !quit_flag.load(Ordering::SeqCst) {
                            api.prevent_close();
                            if let Some(w) = win_handle.get_webview_window("main") {
                                let _ = w.hide();
                            }
                        }
                    }
                    WindowEvent::Moved(pos) => {
                        if pos.x > -30000 && pos.y > -30000 {
                            let state = win_handle.state::<AppState>();
                            let mut guard = state.prefs.lock().unwrap();
                            guard.window_x = Some(pos.x);
                            guard.window_y = Some(pos.y);
                            if let Err(e) = persist_prefs_to_disk(&state.prefs_path, &guard) {
                                eprintln!("保存窗口位置失败 {e}");
                            }
                        }
                    }
                    WindowEvent::Resized(size) => {
                        if size.width >= 280 && size.height >= 280 {
                            let state = win_handle.state::<AppState>();
                            let mut guard = state.prefs.lock().unwrap();
                            guard.window_w = Some(size.width);
                            guard.window_h = Some(size.height);
                            if let Err(e) = persist_prefs_to_disk(&state.prefs_path, &guard) {
                                eprintln!("保存窗口位置失败 {e}");
                            }
                        }
                    }
                    _ => {}
                });
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_meta,
            set_active_note,
            reorder_notes,
            delete_note,
            list_notes,
            read_note,
            create_note,
            save_blocks,
            archive_note,
            merge_blocks,
            get_prefs,
            patch_prefs,
            get_app_info,
            open_data_dir,
            startup::get_autostart_status,
            startup::set_autostart,
            hide_window,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Slip desktop application");
}

#[test]
fn font_patch_preserves_geometry() {
    let prefs:Prefs=serde_json::from_value(serde_json::json!({"windowX":-6,"windowY":12,"windowW":310,"windowH":550,"theme":"charcoal","alwaysOnTop":true})).unwrap();
    assert_eq!(prefs.body_font_size, "medium");
    let mut expected = serde_json::to_value(&prefs).unwrap();
    for (size, want) in [("large", "large"), ("invalid", "medium")] {
        let next = merge_prefs(
            prefs.clone(),
            serde_json::from_value(serde_json::json!({"bodyFontSize":size})).unwrap(),
        );
        expected["bodyFontSize"] = want.into();
        assert_eq!(serde_json::to_value(next).unwrap(), expected);
    }
    expected["bodyFontSize"] = false.into();
    assert_eq!(
        serde_json::from_value::<Prefs>(expected)
            .unwrap()
            .body_font_size,
        "medium"
    );
}

#[test]
fn commit_uses_memory_and_rolls_back_pin() {
    let mut prefs = Prefs {
        window_x: Some(123),
        window_y: Some(-456),
        window_w: Some(456),
        window_h: Some(789),
        ..Prefs::default()
    };
    let patch = || serde_json::from_str::<PrefsPatch>(r#"{"alwaysOnTop":true}"#).unwrap();
    assert!(commit_patch(
        &mut prefs,
        patch(),
        |_| Err("window".into()),
        |_| panic!("unexpected write")
    )
    .is_err());
    assert!(!prefs.always_on_top);
    let mut pins = vec![];
    assert!(commit_patch(
        &mut prefs,
        patch(),
        |v| {
            pins.push(v);
            Ok(())
        },
        |_| Err("disk".into())
    )
    .is_err());
    assert_eq!(pins, [true, false]);
    assert!(!prefs.always_on_top);
    commit_patch(
        &mut prefs,
        patch(),
        |_| Ok(()),
        |next| {
            assert_eq!(
                (next.window_x, next.window_y, next.window_w, next.window_h),
                (Some(123), Some(-456), Some(456), Some(789))
            );
            Ok(())
        },
    )
    .unwrap();
    assert!(prefs.always_on_top);
}

#[cfg(windows)]
#[test]
fn explorer_is_absolute() {
    assert_eq!(
        explorer_path(Some(r"D:\System".into())),
        PathBuf::from(r"D:\System\explorer.exe")
    );
    for root in [None, Some("relative".into())] {
        assert_eq!(
            explorer_path(root),
            PathBuf::from(r"C:\Windows\explorer.exe")
        );
    }
}
