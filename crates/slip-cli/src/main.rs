use serde::{Deserialize, Serialize};
use slip_core::{BlockInput, PatchOp, SlipError, SlipStore};
use std::env;
use std::fs;
use std::io::{self, Read};
use std::path::PathBuf;
use std::process;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateInput {
    title: String,
    color: Option<String>,
    #[serde(default)]
    blocks: Vec<BlockInput>,
    request_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PatchInput {
    note_id: String,
    expected_rev: Option<u64>,
    expected_token: Option<String>,
    operations: Vec<PatchOp>,
    request_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AppendInput {
    note_id: String,
    expected_rev: Option<u64>,
    expected_token: Option<String>,
    blocks: Vec<BlockInput>,
    request_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReplaceInput {
    note_id: String,
    expected_rev: Option<u64>,
    expected_token: Option<String>,
    blocks: Vec<BlockInput>,
    #[serde(default = "default_true")]
    archive_previous: bool,
    request_id: Option<String>,
}

fn default_true() -> bool {
    true
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ArchiveInput {
    note_id: String,
    expected_rev: Option<u64>,
    expected_token: Option<String>,
    archived: bool,
    request_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RestoreInput {
    note_id: String,
    target_rev: u64,
    expected_rev: Option<u64>,
    request_id: Option<String>,
}

#[derive(Serialize)]
struct ErrorOut<'a> {
    error: ErrorBody<'a>,
}

#[derive(Serialize)]
struct ErrorBody<'a> {
    code: &'a str,
    message: String,
}

fn read_input_json(args: &[String]) -> Result<String, SlipError> {
    if let Some(pos) = args.iter().position(|a| a == "--input-file") {
        let path = args
            .get(pos + 1)
            .ok_or_else(|| SlipError::InvalidDocument("--input-file requires a path".into()))?;
        let text = fs::read_to_string(path)?;
        return Ok(text.trim_start_matches('\u{feff}').to_string());
    }
    let mut buf = String::new();
    io::stdin().read_to_string(&mut buf)?;
    Ok(buf.trim_start_matches('\u{feff}').to_string())
}

fn extract_data_dir(raw_args: Vec<String>) -> Result<(Option<PathBuf>, Vec<String>), SlipError> {
    let mut data_dir = None;
    let mut positional = Vec::with_capacity(raw_args.len());
    let mut i = 0;
    while i < raw_args.len() {
        if raw_args[i] == "--data-dir" {
            let val = raw_args
                .get(i + 1)
                .ok_or_else(|| SlipError::InvalidDocument("--data-dir requires a path".into()))?;
            data_dir = Some(PathBuf::from(val));
            i += 2;
        } else {
            positional.push(raw_args[i].clone());
            i += 1;
        }
    }
    Ok((data_dir, positional))
}

fn run() -> Result<serde_json::Value, SlipError> {
    let raw_args: Vec<String> = env::args().skip(1).collect();
    let (data_dir, args) = extract_data_dir(raw_args)?;
    let cmd = args.first().map(|s| s.as_str()).unwrap_or("help");
    if cmd == "help" || cmd == "--help" || cmd == "-h" {
        return Ok(serde_json::json!({
            "commands": [
                "list [--archived]",
                "read <note_id>",
                "diff <note_id> --since-rev <n>",
                "create [--input-file <path> | stdin]",
                "patch [--input-file <path> | stdin]",
                "append [--input-file <path> | stdin]",
                "replace [--input-file <path> | stdin]",
                "archive [--input-file <path> | stdin]",
                "history <note_id>",
                "restore [--input-file <path> | stdin]"
            ]
        }));
    }

    let store = match data_dir {
        Some(dir) => SlipStore::new(dir)?,
        None => SlipStore::open_default()?,
    };

    match cmd {
        "list" => {
            let include_archived = args.iter().any(|a| a == "--archived");
            let notes = store.list_notes(include_archived)?;
            Ok(serde_json::to_value(notes)?)
        }
        "read" => {
            let note_id = args
                .get(1)
                .ok_or_else(|| SlipError::InvalidDocument("read requires <note_id>".into()))?;
            Ok(serde_json::to_value(store.read_note(note_id)?)?)
        }
        "diff" => {
            let note_id = args
                .get(1)
                .ok_or_else(|| SlipError::InvalidDocument("diff requires <note_id>".into()))?;
            let since_pos = args
                .iter()
                .position(|a| a == "--since-rev")
                .ok_or_else(|| SlipError::InvalidDocument("diff requires --since-rev <n>".into()))?;
            let since_rev: u64 = args
                .get(since_pos + 1)
                .and_then(|v| v.parse().ok())
                .ok_or_else(|| SlipError::InvalidDocument("invalid --since-rev".into()))?;
            Ok(serde_json::to_value(store.note_diff(note_id, since_rev)?)?)
        }
        "create" => {
            let input: CreateInput = serde_json::from_str(&read_input_json(&args)?)?;
            Ok(serde_json::to_value(store.create_note(
                input.title,
                input.color,
                input.blocks,
                input.request_id,
            )?)?)
        }
        "patch" => {
            let input: PatchInput = serde_json::from_str(&read_input_json(&args)?)?;
            Ok(serde_json::to_value(store.patch_note(
                &input.note_id,
                input.expected_rev,
                input.expected_token.as_deref(),
                input.operations,
                input.request_id,
            )?)?)
        }
        "append" => {
            let input: AppendInput = serde_json::from_str(&read_input_json(&args)?)?;
            Ok(serde_json::to_value(store.append_blocks(
                &input.note_id,
                input.expected_rev,
                input.expected_token.as_deref(),
                input.blocks,
                input.request_id,
            )?)?)
        }
        "replace" => {
            let input: ReplaceInput = serde_json::from_str(&read_input_json(&args)?)?;
            Ok(serde_json::to_value(store.replace_note(
                &input.note_id,
                input.expected_rev,
                input.expected_token.as_deref(),
                input.blocks,
                input.archive_previous,
                input.request_id,
            )?)?)
        }
        "archive" => {
            let input: ArchiveInput = serde_json::from_str(&read_input_json(&args)?)?;
            Ok(serde_json::to_value(store.archive_note(
                &input.note_id,
                input.expected_rev,
                input.expected_token.as_deref(),
                input.archived,
                input.request_id,
            )?)?)
        }
        "history" => {
            let note_id = args
                .get(1)
                .ok_or_else(|| SlipError::InvalidDocument("history requires <note_id>".into()))?;
            Ok(serde_json::to_value(store.list_history(note_id)?)?)
        }
        "restore" => {
            let input: RestoreInput = serde_json::from_str(&read_input_json(&args)?)?;
            Ok(serde_json::to_value(store.restore_history(
                &input.note_id,
                input.target_rev,
                input.expected_rev,
                input.request_id,
            )?)?)
        }
        _ => Err(SlipError::InvalidDocument(format!("unknown command: {}", cmd))),
    }
}

fn main() {
    match run() {
        Ok(val) => {
            println!("{}", serde_json::to_string_pretty(&val).unwrap());
        }
        Err(err) => {
            let out = ErrorOut {
                error: ErrorBody {
                    code: err.code(),
                    message: err.to_string(),
                },
            };
            eprintln!("{}", serde_json::to_string(&out).unwrap());
            process::exit(1);
        }
    }
}
