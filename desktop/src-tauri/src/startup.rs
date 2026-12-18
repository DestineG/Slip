use serde::Serialize;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutostartStatus {
    state: &'static str,
    supported: bool,
    current_path: Option<String>,
    registered_value: Option<String>,
    is_dev_build: bool,
}

#[cfg(any(windows, test))]
fn normalize(path: &str) -> String {
    let path = path.replace('/', "\\");
    if let Some(unc) = path.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{unc}");
    }
    path.strip_prefix(r"\\?\").unwrap_or(&path).into()
}

#[cfg(any(windows, test))]
fn command(path: &str) -> Result<String, String> {
    let value = format!("\"{}\"", normalize(path));
    if value.encode_utf16().count() > 260 {
        return Err("启动路径超过 260 字符".into());
    }
    Ok(value)
}

#[cfg(any(windows, test))]
fn dev_build(path: &str, debug: bool) -> bool {
    debug || normalize(path).to_lowercase().contains(r"\target\debug\")
}

#[cfg(any(windows, test))]
fn validate_change(change: Option<bool>, is_dev_build: bool) -> Result<(), String> {
    if change.is_some() && is_dev_build {
        return Err("仅正式版支持修改开机自启".into());
    }
    Ok(())
}

#[cfg(windows)]
fn inspect(
    current: &str,
    owned: Option<&str>,
    raw: Option<&winreg::RegValue<'_>>,
) -> (&'static str, Option<String>) {
    use winreg::enums::REG_SZ;
    let Some(raw) = raw else {
        return ("disabled", None);
    };
    if raw.vtype != REG_SZ || raw.bytes.len() % 2 != 0 {
        return ("conflict", None);
    }
    let words: Vec<_> = raw
        .bytes
        .chunks_exact(2)
        .map(|b| u16::from_le_bytes([b[0], b[1]]))
        .collect();
    let Ok(value) = String::from_utf16(words.strip_suffix(&[0]).unwrap_or(&words)) else {
        return ("conflict", None);
    };
    let state = if value == format!("\"{current}\"") {
        "enabled"
    } else if owned == Some(&value)
        && value.starts_with('"')
        && value.ends_with('"')
        && value.len() > 2
        && !value[1..value.len() - 1].contains(['"', '\0'])
    {
        "stale_path"
    } else {
        "conflict"
    };
    (state, Some(value))
}

#[cfg(windows)]
fn access(state: &super::AppState, change: Option<bool>) -> Result<AutostartStatus, String> {
    use std::io::ErrorKind::NotFound;
    use winreg::{enums::*, RegKey};
    const RUN: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
    const NAME: &str = "SlipDesktop";
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let exe = exe.canonicalize().unwrap_or(exe);
    let current = normalize(exe.to_str().ok_or("启动路径无法编码")?);
    let is_dev_build = dev_build(&current, cfg!(debug_assertions));
    validate_change(change, is_dev_build)?;
    let desired = if change == Some(true) {
        Some(command(&current)?)
    } else {
        None
    };
    let mut prefs = state.prefs.lock().unwrap();
    let hive = RegKey::predef(HKEY_CURRENT_USER);
    let rights = KEY_QUERY_VALUE | if change.is_some() { KEY_SET_VALUE } else { 0 };
    let key = match hive.open_subkey_with_flags(RUN, rights) {
        Ok(key) => Some(key),
        Err(e) if e.kind() == NotFound && change == Some(true) => Some(
            hive.create_subkey_with_flags(RUN, rights)
                .map_err(|e| e.to_string())?
                .0,
        ),
        Err(e) if e.kind() == NotFound => None,
        Err(e) => return Err(e.to_string()),
    };
    let read = || match &key {
        None => Ok(None),
        Some(k) => match k.get_raw_value(NAME) {
            Ok(v) => Ok(Some(v)),
            Err(e) if e.kind() == NotFound => Ok(None),
            Err(e) => Err(e.to_string()),
        },
    };
    let mut raw = read()?;
    if let Some(enabled) = change {
        let (status, _) = inspect(
            &current,
            prefs.autostart_registered_command.as_deref(),
            raw.as_ref(),
        );
        if status == "conflict" {
            return Err("启动项已被其他程序占用".into());
        }
        if let Some(k) = &key {
            if let Some(value) = &desired {
                k.set_value(NAME, value).map_err(|e| e.to_string())?;
            } else if raw.is_some() {
                if let Err(e) = k.delete_value(NAME) {
                    if e.kind() != NotFound {
                        return Err(e.to_string());
                    }
                }
            }
        }
        let after = read()?;
        let (status, _) = inspect(&current, None, after.as_ref());
        if status != if enabled { "enabled" } else { "disabled" } {
            return Err("启动项写入后校验失败".into());
        }
        let mut next = prefs.clone();
        next.autostart_registered_command = desired;
        if let Err(e) = super::persist_prefs_to_disk(&state.prefs_path, &next) {
            if let Some(k) = &key {
                if read()? == after && raw != after {
                    let rollback = match &raw {
                        Some(old) => k.set_raw_value(NAME, old),
                        None => k.delete_value(NAME),
                    };
                    rollback.map_err(|err| format!("保存启动项归属失败 {e}，恢复失败 {err}"))?;
                }
            }
            return Err(format!("保存启动项归属失败 {e}"));
        }
        *prefs = next;
        raw = after;
    }
    let (state, registered_value) = inspect(
        &current,
        prefs.autostart_registered_command.as_deref(),
        raw.as_ref(),
    );
    Ok(AutostartStatus {
        state,
        supported: true,
        is_dev_build,
        current_path: Some(current),
        registered_value,
    })
}

#[cfg(not(windows))]
fn access(_: &super::AppState, _: Option<bool>) -> Result<AutostartStatus, String> {
    Ok(AutostartStatus {
        state: "unsupported",
        supported: false,
        is_dev_build: false,
        current_path: None,
        registered_value: None,
    })
}

#[tauri::command]
pub fn get_autostart_status(
    state: tauri::State<'_, super::AppState>,
) -> Result<AutostartStatus, String> {
    access(&state, None)
}
#[tauri::command]
pub fn set_autostart(
    state: tauri::State<'_, super::AppState>,
    enabled: bool,
) -> Result<AutostartStatus, String> {
    access(&state, Some(enabled))
}

#[test]
fn startup_values() {
    let path = r"C:\Slip App\slip.exe";
    assert_eq!(
        command(r"\\?\C:\Slip App\slip.exe").unwrap(),
        format!("\"{path}\"")
    );
    assert!(command(&"a".repeat(258)).is_ok());
    assert!(command(&"a".repeat(259)).is_err());
}

#[test]
fn debug_builds_can_only_read_startup_status() {
    let path = r"C:\Slip App\slip.exe";
    for change in [Some(true), Some(false)] {
        assert!(validate_change(change, dev_build(path, true)).is_err());
        assert!(validate_change(change, dev_build(r"C:\target\Debug\slip.exe", false)).is_err());
        assert!(validate_change(change, dev_build(path, false)).is_ok());
    }
    assert!(validate_change(None, true).is_ok());
}

#[cfg(windows)]
#[test]
fn exact_registry_ownership() {
    use winreg::{enums::REG_EXPAND_SZ, types::ToRegValue};
    let path = r"C:\Slip App\slip.exe";
    let quoted = command(path).unwrap();
    let old = command(r"D:\old\slip.exe").unwrap();
    let classify =
        |value: &str, owned: Option<&str>| inspect(path, owned, Some(&value.to_reg_value())).0;
    assert_eq!(inspect(path, None, None).0, "disabled");
    assert_eq!(classify(&quoted, None), "enabled");
    assert_eq!(classify(path, None), "conflict");
    assert_eq!(classify(&old, None), "conflict");
    assert_eq!(classify(&old, Some(&old)), "stale_path");
    assert_eq!(classify(&format!("{quoted} --args"), None), "conflict");
    let mut raw = quoted.to_reg_value();
    raw.vtype = REG_EXPAND_SZ;
    assert_eq!(inspect(path, Some(&quoted), Some(&raw)).0, "conflict");
}
